import { describe, expect, it, vi } from 'vite-plus/test';

import {
  createPiAiCompletion,
  type PiAiCompletionRequest,
} from '../../src/translator/llm-client';
import { deferred } from '../helpers';

type StreamEvent = { event?: string; data: unknown };
const event = (
  type: string,
  data: Record<string, unknown> = {},
): StreamEvent => ({
  event: type,
  data: { type, ...data },
});
const streamResponse = (events: StreamEvent[]) =>
  new Response(
    events
      .map(
        ({ event, data }) =>
          `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
const complete = (options: Partial<PiAiCompletionRequest>) =>
  createPiAiCompletion({
    protocol: 'openai-completions',
    endpoint: 'https://api.example.test',
    key: 'test-key',
    model: 'model-1',
    messages: [{ role: 'user', content: 'source' }],
    ...options,
  });
const captureRequest = (events: StreamEvent[]) => {
  const fetch = vi.fn(async (_input: unknown, _init?: RequestInit) =>
    streamResponse(events),
  );
  return {
    fetch,
    request: () => {
      const [url, init] = fetch.mock.calls[0]!;
      return {
        url: String(url),
        body: JSON.parse(String(init?.body)),
        headers: Object.fromEntries(new Headers(init?.headers)),
      };
    },
  };
};
const responseText = (text: string, outputIndex = 0) => [
  event('response.output_item.added', {
    output_index: outputIndex,
    item: { type: 'message', role: 'assistant', content: [] },
  }),
  event('response.output_text.delta', {
    output_index: outputIndex,
    content_index: 0,
    delta: text,
  }),
];
const anthropicStart = () =>
  event('message_start', {
    message: {
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'claude-test',
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  });
const anthropicBlock = (
  index: number,
  type: 'text' | 'thinking',
  text: string,
) => [
  event('content_block_start', { index, content_block: { type, [type]: '' } }),
  event('content_block_delta', {
    index,
    delta: { type: `${type}_delta`, [type]: text },
  }),
  event('content_block_stop', { index }),
];

describe('createPiAiCompletion', () => {
  it('OpenAI Chat 透传参数并分离思考与正文', async () => {
    const transport = captureRequest([
      {
        data: {
          choices: [{ index: 0, delta: { reasoning_content: 'internal' } }],
        },
      },
      { data: { choices: [{ index: 0, delta: { content: '#1:译文' } }] } },
      { data: { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } },
      { data: '[DONE]' },
    ]);
    const result = await complete({
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'source' },
      ],
      requestParams: { reasoning_effort: 'low' },
      fetch: transport.fetch,
    });
    expect(transport.request()).toMatchObject({
      url: 'https://api.example.test/v1/chat/completions',
      body: { model: 'model-1', stream: true, reasoning_effort: 'low' },
    });
    expect(result).toMatchObject({
      text: '#1:译文',
      reasoning: 'internal',
      finishReason: 'stop',
    });
  });

  it('OpenAI Responses 透传参数并隔离思考摘要', async () => {
    const reasoning = {
      type: 'reasoning',
      id: 'reasoning-1',
      summary: [{ type: 'summary_text', text: 'internal' }],
    };
    const message = {
      type: 'message',
      id: 'message-1',
      role: 'assistant',
      content: [{ type: 'output_text', text: '#1:译文' }],
    };
    const transport = captureRequest([
      event('response.output_item.added', {
        output_index: 0,
        item: { ...reasoning, summary: [] },
      }),
      event('response.reasoning_summary_text.delta', {
        output_index: 0,
        summary_index: 0,
        delta: 'internal',
      }),
      event('response.output_item.done', { output_index: 0, item: reasoning }),
      ...responseText('#1:译文', 1),
      event('response.output_item.done', { output_index: 1, item: message }),
      event('response.completed', {
        response: {
          id: 'response-1',
          status: 'completed',
          output: [reasoning, message],
        },
      }),
    ]);
    const result = await complete({
      protocol: 'openai-responses',
      endpoint: 'https://api.example.test/v1',
      requestParams: { reasoning: { effort: 'high' } },
      fetch: transport.fetch,
    });
    expect(transport.request()).toMatchObject({
      url: 'https://api.example.test/v1/responses',
      body: {
        model: 'model-1',
        stream: true,
        store: false,
        reasoning: { effort: 'high' },
      },
    });
    expect(result).toMatchObject({ text: '#1:译文', reasoning: 'internal' });
  });

  it('Anthropic 提取顶层 system 并解析 text/thinking 块', async () => {
    const transport = captureRequest([
      anthropicStart(),
      ...anthropicBlock(0, 'thinking', 'internal'),
      ...anthropicBlock(1, 'text', '#1:译文'),
      event('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
      }),
      event('message_stop'),
    ]);
    const result = await complete({
      protocol: 'anthropic-messages',
      endpoint: 'https://anthropic.example.test/v1',
      model: 'claude-test',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'source' },
      ],
      requestParams: {
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
      },
      fetch: transport.fetch,
    });
    expect(transport.request()).toMatchObject({
      url: 'https://anthropic.example.test/v1/messages?beta=true',
      body: {
        system: [{ text: 'system' }],
        max_tokens: expect.any(Number),
        stream: true,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
        messages: [{ role: 'user', content: 'source' }],
      },
      headers: {
        'anthropic-version': expect.any(String),
        'x-api-key': 'test-key',
      },
    });
    expect(result).toMatchObject({
      text: '#1:译文',
      reasoning: 'internal',
      finishReason: 'stop',
    });
  });

  it('网络失败保留 fetch 原始异常并归类为可重试请求错误', async () => {
    const error = new TypeError('fetch failed');
    await expect(
      complete({
        fetch: async () => {
          throw error;
        },
      }),
    ).rejects.toMatchObject({
      kind: 'request',
      cause: { name: 'PiAiRequestError', status: undefined, cause: error },
    });
  });

  it.each([400, 401, 408, 429, 500])(
    'HTTP %s 在客户端只请求一次并按状态分类',
    async (status) => {
      const fetch = vi.fn(async () =>
        Response.json(
          { error: { code: 'provider_error', message: 'provider failed' } },
          { status },
        ),
      );
      const pending = complete({ fetch });
      if (status === 400 || status === 401) {
        await expect(pending).rejects.toMatchObject({
          name: 'PiAiRequestError',
          status,
          message: expect.stringContaining('provider failed'),
        });
      } else {
        await expect(pending).rejects.toMatchObject({
          kind: 'request',
          cause: { name: 'PiAiRequestError', status },
        });
      }
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('Anthropic 流中 error 事件拒绝残缺文本', async () => {
    await expect(
      complete({
        protocol: 'anthropic-messages',
        endpoint: 'https://anthropic.example.test/v1/messages',
        fetch: async () =>
          streamResponse([
            anthropicStart(),
            ...anthropicBlock(0, 'text', '#1:部分译文'),
            event('error', {
              error: {
                type: 'overloaded_error',
                message: 'provider overloaded',
              },
            }),
          ]),
      }),
    ).rejects.toThrow(/overloaded_error.*provider overloaded/);
  });

  it('Responses response.failed 拒绝残缺文本并保留 HTTP 状态', async () => {
    await expect(
      complete({
        protocol: 'openai-responses',
        endpoint: 'https://api.example.test/v1/responses',
        fetch: async () =>
          streamResponse([
            ...responseText('#1:部分译文'),
            event('response.failed', {
              response: {
                id: 'response-1',
                status: 'failed',
                error: { code: 'server_error', message: 'provider failed' },
              },
            }),
          ]),
      }),
    ).rejects.toMatchObject({
      kind: 'request',
      cause: {
        name: 'PiAiRequestError',
        status: 200,
        message: expect.stringMatching(/server_error.*provider failed/),
      },
    });
  });

  it.each([
    [
      'openai-responses',
      responseText('#1:部分译文'),
      /terminal response event/,
    ],
    ['anthropic-messages', [anthropicStart()], /message_stop/],
  ] as const)(
    '%s 缺少终态事件时拒绝结果',
    async (protocol, events, message) => {
      await expect(
        complete({ protocol, fetch: async () => streamResponse([...events]) }),
      ).rejects.toThrow(message);
    },
  );

  it('Responses token 截断归类为 degraded', async () => {
    await expect(
      complete({
        protocol: 'openai-responses',
        fetch: async () =>
          streamResponse([
            event('response.incomplete', {
              response: {
                id: 'response-1',
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                output: [],
              },
            }),
          ]),
      }),
    ).rejects.toMatchObject({
      kind: 'degraded',
      message: expect.stringMatching(/输出被截断/),
      cause: { name: 'PiAiRequestError', status: 200 },
    });
  });

  it('已完成但正文为空时归类为 lines', async () => {
    await expect(
      complete({
        protocol: 'openai-responses',
        fetch: async () =>
          streamResponse([
            event('response.completed', {
              response: { id: 'response-1', status: 'completed', output: [] },
            }),
          ]),
      }),
    ).rejects.toMatchObject({ kind: 'lines', message: '响应正文为空' });
  });

  it('传递 AbortSignal 并在取消时抛出 AbortError', async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const request = complete({
      signal: controller.signal,
      fetch: async (_input, init): Promise<Response> => {
        started.resolve();
        expect(init?.signal).toBeDefined();
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        });
      },
    });
    await started.promise;
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  });
});
