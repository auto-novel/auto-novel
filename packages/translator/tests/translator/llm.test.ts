import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { TranslationRejected } from '../../src/errors';
import { TRANSLATION_RETRIES } from '../../src/executor/segment/attempt';
import { chapterPresets } from '../../src/metadata';
import {
  OpenAiTranslator,
  OpenAiSegmentBackend,
  type OpenAiSegmentConfig,
} from '../../src/translator/llm';
import * as client from '../../src/translator/llm-client';

const execution = () => ({
  signal: new AbortController().signal,
  onProgress: () => {},
});
const segmentConfig = (config: Partial<OpenAiSegmentConfig> = {}) => ({
  endpoint: 'https://api.example.test',
  key: 'test-key',
  model: 'model-1',
  ...config,
});
const createTranslator = (config?: Partial<OpenAiSegmentConfig>) =>
  new OpenAiTranslator(segmentConfig(config));

describe('OpenAiTranslator', () => {
  beforeEach(() => {
    vi.spyOn(client, 'createPiAiCompletion').mockResolvedValue({
      text: '#1:译文',
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('整章策略按预设调用客户端，只将正文交给章节解析器', async () => {
    const preset = chapterPresets[0].models[0];
    const translator = new OpenAiTranslator({
      strategy: 'chapter',
      preset,
      key: 'test-key',
    });
    vi.mocked(client.createPiAiCompletion).mockResolvedValue({
      text: '{"translations":[{"id":"p0000","text":"译文"}]}',
      reasoning: 'internal',
    });
    await expect(
      translator.translate({ lines: ['原文'] }, execution()),
    ).resolves.toEqual(['译文']);
    expect(client.createPiAiCompletion).toHaveBeenCalledExactlyOnceWith({
      protocol: preset.protocol,
      endpoint: preset.endpoint,
      model: preset.model,
      requestParams: preset.requestParams,
      key: 'test-key',
      signal: expect.any(AbortSignal),
      messages: [
        { role: 'system', content: expect.stringContaining(preset.rules) },
        { role: 'user', content: expect.stringContaining('p0000#原文') },
      ],
    });
  });

  it('保留真实客户端集成：流式正文进入默认解析器，思考不污染译文', async () => {
    vi.mocked(client.createPiAiCompletion).mockRestore();
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          [
            {
              choices: [{ index: 0, delta: { reasoning_content: 'internal' } }],
            },
            { choices: [{ index: 0, delta: { content: '#1:译文' } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ]
            .map((data) => `data: ${JSON.stringify(data)}\n\n`)
            .join('') + 'data: [DONE]\n\n',
          {
            headers: { 'content-type': 'text/event-stream' },
          },
        ),
    );
    await expect(
      createTranslator().translate({ lines: ['原文'] }, execution()),
    ).resolves.toEqual(['译文']);
  });

  it('将配置、提示词、上下文和取消信号交给客户端，仅解析正文并记录思考', async () => {
    vi.mocked(client.createPiAiCompletion).mockResolvedValue({
      text: '译文',
      reasoning: 'internal',
    });
    const messages = [{ role: 'user' as const, content: '定制提示' }];
    const build = vi.fn(() => messages);
    const parseAnswer = vi.fn(() => ['译文']);
    const log = vi.fn();
    const backend = new OpenAiSegmentBackend(
      segmentConfig({
        profile: {
          id: 'openai-responses',
          values: { reasoning_effort: 'high' },
        },
        promptBuilder: { build, parseAnswer },
        log,
      }),
      true,
    );
    const context = { previousSource: '前文' };
    const signal = new AbortController().signal;
    await expect(
      backend.translate({
        lines: ['原文'],
        context,
        signal,
        attempt: 0,
      }),
    ).resolves.toEqual(['译文']);
    expect(build).toHaveBeenCalledWith(['原文'], context);
    expect(client.createPiAiCompletion).toHaveBeenCalledWith({
      protocol: 'openai-responses',
      endpoint: 'https://api.example.test',
      key: 'test-key',
      model: 'model-1',
      messages,
      requestParams: { reasoning: { effort: 'high' } },
      sessionId: expect.any(String),
      signal,
    });
    expect(parseAnswer).toHaveBeenCalledWith('译文', ['原文']);
    expect(log).toHaveBeenCalledWith('思考：internal');
  });

  it('自定义解析器返回行内换行时进入重试', async () => {
    const parseAnswer = vi
      .fn()
      .mockReturnValueOnce(['译\n文'])
      .mockReturnValue(['译文']);
    const translator = createTranslator({
      promptBuilder: { build: () => [], parseAnswer },
    });
    await expect(
      translator.translate({ lines: ['原文'] }, execution()),
    ).resolves.toEqual(['译文']);
    expect(parseAnswer).toHaveBeenCalledTimes(2);
  });

  it('解析失败保留原始异常并归类为 lines', async () => {
    const error = new Error('无法解析编号');
    const backend = new OpenAiSegmentBackend(
      segmentConfig({
        promptBuilder: {
          build: () => [],
          parseAnswer: () => {
            throw error;
          },
        },
      }),
      true,
    );
    await expect(
      backend.translate({ lines: ['原文'], attempt: 0 }),
    ).rejects.toMatchObject({ kind: 'lines', cause: error });
  });

  it('缺少行编号重试耗尽后触发内容降级', async () => {
    vi.mocked(client.createPiAiCompletion).mockResolvedValue({ text: '译文' });
    const translator = createTranslator();
    const fallback = vi
      .spyOn(OpenAiSegmentBackend.prototype, 'fallback')
      .mockResolvedValue(['译文']);
    await expect(
      translator.translate({ lines: ['原文'] }, execution()),
    ).resolves.toEqual(['译文']);
    expect(client.createPiAiCompletion).toHaveBeenCalledTimes(
      TRANSLATION_RETRIES,
    );
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('客户端请求错误恢复后不降级，重试共用会话', async () => {
    vi.mocked(client.createPiAiCompletion).mockRejectedValueOnce(
      new TranslationRejected('request', 'temporary failure'),
    );
    const translator = createTranslator();
    const fallback = vi.spyOn(OpenAiSegmentBackend.prototype, 'fallback');
    await expect(
      translator.translate({ lines: ['原文'] }, execution()),
    ).resolves.toEqual(['译文']);
    const calls = vi.mocked(client.createPiAiCompletion).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0].sessionId).toBe(calls[0]![0].sessionId);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('客户端不可重试错误原样抛出', async () => {
    const error = new client.PiAiRequestError(
      'openai-completions',
      401,
      'invalid key',
    );
    vi.mocked(client.createPiAiCompletion).mockRejectedValue(error);
    await expect(
      createTranslator().translate({ lines: ['原文'] }, execution()),
    ).rejects.toBe(error);
    expect(client.createPiAiCompletion).toHaveBeenCalledOnce();
  });
});
