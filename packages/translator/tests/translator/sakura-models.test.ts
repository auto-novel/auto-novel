import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { SakuraTranslator } from '../../src/translator/sakura';

// 官方 GGUF 张量目录计算出的元数据；v1.0 Q4_K_M 同时经 llama-server 实测核对。
const qwen25Meta = {
  vocab_type: 2,
  n_vocab: 152064,
  n_ctx_train: 131072,
  n_embd: 5120,
  n_params: 14770033664,
  size: 8982142976,
};
const qwen3Meta = {
  vocab_type: 2,
  n_vocab: 151936,
  n_ctx_train: 32768,
  n_embd: 5120,
  n_params: 14768307200,
};
const officialModels = [
  {
    id: 'sakura-14b-qwen2.5-v1.0-q4km',
    meta: qwen25Meta,
    version: '1.0',
  },
  ...(
    [
      ['iq4xs', 8174402560],
      ['q4km', 8995793920],
      ['q6k', 12115978240],
    ] as const
  ).map(([quant, size]) => ({
    id: `sakura-14b-qwen3-v2.0beta1-${quant}`,
    meta: { ...qwen3Meta, size },
    version: '2.0',
  })),
];

const stubModel = (id: string, meta: Record<string, number>) =>
  vi.stubGlobal('fetch', async () =>
    Response.json({ data: [{ id, meta: { ...meta, n_ctx: 4096 } }] }),
  );
const create = () =>
  SakuraTranslator.create({ endpoint: 'http://127.0.0.1:8080' });

afterEach(() => vi.unstubAllGlobals());

describe('新增 Sakura 官方模型', () => {
  it.each(
    officialModels.flatMap((model) =>
      ['', '.gguf'].map((suffix) => ({ ...model, suffix })),
    ),
  )('$id$suffix 根据实际元数据通过审批并选择提示词版本', async (model) => {
    stubModel(model.id + model.suffix, model.meta);
    const translator = await create();
    expect(translator.trusted).toBe(true);
    expect(translator.untrustedReason).toBeUndefined();
    expect(translator.currentVersion).toBe(model.version);
    expect(translator.model?.id).toBe(model.id);
  });

  it.each(
    officialModels.flatMap((model) =>
      Object.keys(model.meta).map((field) => ({ ...model, field })),
    ),
  )('$id 的 $field 不符时继续拒绝上传', async ({ id, meta, field }) => {
    const changed: Record<string, number> = { ...meta };
    changed[field] += 1;
    stubModel(id, changed);
    const translator = await create();
    expect(translator.trusted).toBe(false);
    expect(translator.untrustedReason).toContain('模型检查未通过');
  });

  it('不能将同系列另一种量化的元数据用于获准模型', async () => {
    stubModel('sakura-14b-qwen3-v2.0beta1-q4km', {
      ...qwen3Meta,
      size: 8174402560,
    });
    expect((await create()).trusted).toBe(false);
  });

  it('未单独获准的版本不会因模型族相同而允许上传', async () => {
    stubModel('sakura-14b-qwen3-v2.0beta2-q4km', {
      ...qwen3Meta,
      size: 8995793920,
    });
    const translator = await create();
    expect(translator.trusted).toBe(false);
    expect(translator.untrustedReason).toContain('禁止上传');
  });

  it('元数据缺失时继续拒绝上传', async () => {
    stubModel('sakura-14b-qwen3-v2.0beta1-q4km', qwen3Meta);
    expect((await create()).trusted).toBe(false);
  });

  it('v2.0 仍保留前文长度的审批约束', async () => {
    stubModel('sakura-14b-qwen3-v2.0beta1-q4km', {
      ...qwen3Meta,
      size: 8995793920,
    });
    const translator = await SakuraTranslator.create({
      endpoint: 'http://127.0.0.1:8080',
      prevSegLength: 0,
    });
    expect(translator.trusted).toBe(false);
    expect(translator.untrustedReason).toBe('前文长度不是500');
  });

  it('v2.0 翻译请求实际使用新版模板并返回按行译文', async () => {
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === 'GET') {
          return Response.json({
            data: [
              {
                id: 'sakura-14b-qwen3-v2.0beta1-q4km.gguf',
                meta: { ...qwen3Meta, size: 8995793920 },
              },
            ],
          });
        }
        requests.push(await request.json());
        return Response.json({
          choices: [{ message: { content: '小樱笑了。<|im_end|>' } }],
          usage: { completion_tokens: 6 },
        });
      },
    );
    const translator = await create();
    await expect(
      translator.translateSegment({
        lines: ['桜は笑った。'],
        context: { glossary: { 桜: '小樱' }, previousSource: '前文。' },
        attempt: 0,
      }),
    ).resolves.toEqual(['小樱笑了。']);
    expect(requests).toEqual([
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content:
              '根据以下术语表（可以为空）：\n桜->小樱\n将下面的日文文本根据对应关系和备注翻译成中文：桜は笑った。',
          },
        ],
      }),
    ]);
  });
});
