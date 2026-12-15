import ky from 'ky';
import { describe, expect, it, vi } from 'vite-plus/test';

import { createGlossaryCodec } from '../../src/translator/youdao-glossary';
import { TranslationUnavailable } from '../../src/errors';
import { YoudaoTranslator } from '../../src/translator/youdao';

const api = vi.hoisted(() => ({ webtranslate: vi.fn() }));
vi.mock('../../src/translator/youdao-client', () => ({
  createYoudaoApi: () => api,
}));

describe('createGlossaryCodec', () => {
  it('按最长术语优先替换，并在译文中还原', () => {
    const codec = createGlossaryCodec({
      太郎: '小太郎',
      山田太郎: '山田君',
      花子: '小花',
    });
    const encoded = codec.encode(['山田太郎と太郎と花子']);
    expect(encoded[0]).not.toContain('太郎');
    expect(encoded[0]).not.toContain('花子');
    expect(codec.decode(encoded)).toEqual(['山田君と小太郎と小花']);
  });

  it('还原时去掉术语值里的备注', () => {
    const codec = createGlossaryCodec({ 太郎: '小太郎#男性，昵称' });
    expect(codec.decode(codec.encode(['太郎']))).toEqual(['小太郎']);
  });

  it('容忍译文丢失 $ 或插入空格', () => {
    const codec = createGlossaryCodec({ 太郎: '小太郎' });
    const encoded = codec.encode(['太郎'])[0];
    const token = encoded.slice(1);
    expect(codec.decode([encoded])).toEqual(['小太郎']);
    expect(codec.decode([`$ ${token}`])).toEqual(['小太郎']);
    expect(codec.decode([token])).toEqual(['小太郎']);
  });
});

describe('YoudaoTranslator 术语表集成', () => {
  it.each([50, 60, 99])('有道错误码 %i 直接报告服务不可用', async (code) => {
    api.webtranslate.mockReset().mockResolvedValue({ json: { code } });
    const translator = new YoudaoTranslator({ client: ky });
    await expect(
      translator.translate(
        { lines: ['原文'] },
        { signal: new AbortController().signal, onProgress: vi.fn() },
      ),
    ).rejects.toBeInstanceOf(TranslationUnavailable);
    expect(api.webtranslate).toHaveBeenCalledTimes(1);
  });

  it('有道整任务过滤空行图片并还原术语，语言修复成功后不额外请求', async () => {
    api.webtranslate.mockReset();
    api.webtranslate
      .mockResolvedValueOnce({ json: { code: 40 } })
      .mockImplementationOnce(async (text: string) => ({
        json: {
          code: 0,
          translateResult: text.split('\n').map((tgt) => [{ tgt }]),
        },
      }));
    const translator = new YoudaoTranslator({ client: ky });
    const onProgress = vi.fn();
    await expect(
      translator.translate(
        {
          lines: ['  太郎', '', '<图片>url'],
          glossary: { 太郎: '小太郎#备注' },
        },
        { signal: new AbortController().signal, onProgress },
      ),
    ).resolves.toEqual(['  小太郎', '', '<图片>url']);
    expect(api.webtranslate).toHaveBeenCalledTimes(2);
    expect(api.webtranslate.mock.calls.map((call) => call[1])).toEqual([
      'en',
      'en',
    ]);
    expect(onProgress.mock.calls.flat()).toEqual([0, 100]);
  });
});
