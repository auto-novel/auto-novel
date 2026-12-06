import ky from 'ky';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createTranslator } from '../../src/translator';
import { SakuraTranslator } from '../../src/translator/sakura';
import { YoudaoTranslator } from '../../src/translator/youdao';
import { deferred } from '../helpers';

const sakuraMeta = {
  vocab_type: 2,
  n_vocab: 152064,
  n_ctx_train: 131072,
  n_embd: 5120,
  n_params: 14770033664,
  size: 8180228096,
};

const stubModels = (id: string, meta: Record<string, number> = sakuraMeta) =>
  vi.stubGlobal('fetch', async () => Response.json({ data: [{ id, meta }] }));
const createSakura = (prevSegLength?: number) =>
  createTranslator({
    kind: 'sakura',
    endpoint: 'http://127.0.0.1:8080',
    prevSegLength,
  });

describe('createTranslator', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('youdao 类型透传 client/log 并等待初始化完成', async () => {
    const keyResponse = deferred<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response())
      .mockReturnValueOnce(keyResponse.promise);
    const client = ky.create({ fetch });
    const log = vi.fn();
    let resolved = false;
    const pending = createTranslator({ kind: 'youdao', client, log }).then(
      (translator) => {
        resolved = true;
        return translator;
      },
    );

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(resolved).toBe(false);
    keyResponse.resolve(Response.json({ data: { secretKey: 'test-key' } }));

    const translator = await pending;
    expect(translator).toBeInstanceOf(YoudaoTranslator);
    expect(translator).toMatchObject({ log, trusted: true });
  });

  it('sakura 类型探测模型并给出可信状态', async () => {
    stubModels('sakura-14b-qwen2.5-v1.0-iq4xs.gguf');
    const log = vi.fn();
    const translator = await createTranslator({
      kind: 'sakura',
      endpoint: 'http://127.0.0.1:8080',
      log,
    });
    expect(translator).toBeInstanceOf(SakuraTranslator);
    expect(translator).toMatchObject({ log, trusted: true });
    expect(translator.untrustedReason).toBeUndefined();
  });

  it.each([
    [
      'sakura-14b-qwen2.5-v1.0-iq4xs',
      { ...sakuraMeta, n_ctx_train: 4096 },
      '模型检查未通过',
    ],
    ['some-other-model', sakuraMeta, '禁止上传'],
  ])('模型 %s 未通过白名单或元数据检查时拒绝上传', async (id, meta, reason) => {
    stubModels(id, meta);
    const translator = await createSakura();
    expect(translator.trusted).toBe(false);
    expect(translator.untrustedReason).toContain(reason);
  });

  it('非标准前文长度只影响可信资格，缓存与可信实例隔离', async () => {
    stubModels('sakura-14b-qwen2.5-v1.0-iq4xs');
    const trusted = await createSakura();
    const untrusted = await createSakura(0);
    expect(untrusted.trusted).toBe(false);
    expect(untrusted.untrustedReason).toBe('前文长度不是500');
    if (
      !(trusted instanceof SakuraTranslator) ||
      !(untrusted instanceof SakuraTranslator)
    ) {
      throw new Error('非 Sakura 实例');
    }
    const input = { lines: ['原文'] };
    expect(trusted.getCacheKey?.(input)).toBeDefined();
    expect(untrusted.getCacheKey?.(input)).not.toBe(
      trusted.getCacheKey?.(input),
    );
  });
});
