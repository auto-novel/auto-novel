import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import {
  createTranslator,
  TranslationScheduler,
  type InputReservation,
} from '../src';
import type { PromptBuilder } from '../src/advanced';
import { createPiAiCompletion } from '../src/translator/llm-client';
import { deferred } from './helpers';

vi.mock('../src/translator/llm-client', () => ({
  createPiAiCompletion: vi.fn(async () => ({ text: '译文' })),
}));

const schedulers: TranslationScheduler[] = [];
beforeEach(() => {
  vi.mocked(createPiAiCompletion)
    .mockReset()
    .mockResolvedValue({ text: '译文' });
});
afterEach(() =>
  schedulers.splice(0).forEach((scheduler) => scheduler.dispose()),
);

async function createGatedTranslator(
  requestConcurrency: number,
  segmentLength = 1,
  parseAnswer: PromptBuilder['parseAnswer'] = (_answer, source) =>
    source.map((line) => `译${line}`),
) {
  const gates: ReturnType<typeof deferred<{ text: string }>>[] = [];
  let active = 0;
  let peak = 0;
  vi.mocked(createPiAiCompletion).mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    const gate = deferred<{ text: string }>();
    gates.push(gate);
    try {
      return await gate.promise;
    } finally {
      active--;
    }
  });
  const translator = await createTranslator({
    kind: 'openai',
    endpoint: 'https://example.test',
    key: 'test-key',
    model: 'test-model',
    requestConcurrency,
    segmentLength,
    promptBuilder: {
      build: () => [],
      parseAnswer,
    },
  });
  const scheduler = new TranslationScheduler();
  schedulers.push(scheduler);
  const unregister = scheduler.register(translator);
  return { translator, scheduler, unregister, gates, peak: () => peak };
}

describe('公开任务 API 集成', () => {
  it('大章独自并行占满请求槽，剩余工作下降时提前索取下一章', async () => {
    const { scheduler, gates, peak } = await createGatedTranslator(3);
    const lines = Array.from({ length: 12 }, (_, index) => `原文${index}`);
    const onProgress = vi.fn();
    const onUpdate = vi.fn();
    let complete = false;
    const large = scheduler
      .submit({ lines, onProgress, onUpdate })
      .then((result) => {
        complete = true;
        return result;
      });
    expect(scheduler.reserveInput()).toBeUndefined();
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    for (let index = 0; index < 7; index++) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(index));
      gates[index].resolve({ text: '译文' });
    }
    let reserved: InputReservation | undefined;
    await vi.waitFor(() => {
      reserved = scheduler.reserveInput();
      expect(reserved).toBeDefined();
    });
    expect(complete).toBe(false);
    const next = reserved!.submit({ lines: ['下一章'] });
    for (let index = 7; index < 13; index++) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(index));
      gates[index].resolve({ text: '译文' });
    }
    await expect(large).resolves.toEqual(lines.map((line) => `译${line}`));
    await expect(next).resolves.toEqual(['译下一章']);
    expect(peak()).toBe(3);
    expect(onProgress).toHaveBeenLastCalledWith(100);
    expect(
      onUpdate.mock.calls
        .map(([event]) => event)
        .sort((a, b) => a.start - b.start),
    ).toEqual(
      lines.map((line, start) => ({
        status: 'completed',
        start,
        end: start + 1,
        lines: [`译${line}`],
      })),
    );
  });

  it('立即停止会中止内置翻译器请求，不再发送该章剩余分段，晚到请求仍占槽', async () => {
    const { scheduler, translator, unregister, gates, peak } =
      await createGatedTranslator(1);
    const large = scheduler.submit({ lines: ['甲', '乙', '丙'] });
    const rejected = expect(large).rejects.toMatchObject({
      name: 'AbortError',
    });
    const next = scheduler.submit({ lines: ['下一章'] });
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    unregister({ abort: true });
    await rejected;
    expect(
      vi.mocked(createPiAiCompletion).mock.calls[0]![0].signal?.aborted,
    ).toBe(true);
    scheduler.register(translator);
    expect(gates).toHaveLength(1);
    gates[0].resolve({ text: '晚到' });
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1].resolve({ text: '译文' });
    await expect(next).resolves.toEqual(['译下一章']);
    expect(gates).toHaveLength(2);
    expect(peak()).toBe(1);
  });

  it('整段重试和逐行降级与其他章节共享请求上限', async () => {
    // 多行解析始终失败，三次重试后降级为串行单行请求。
    const { scheduler, gates, peak } = await createGatedTranslator(
      2,
      100,
      (_answer, source) =>
        source.length > 1 ? [] : source.map((line) => `译${line}`),
    );
    const large = scheduler.submit({ lines: ['甲', '乙'] });
    const short = scheduler.submit({ lines: ['丙'] });
    for (let index = 0; index < 6; index++) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(index));
      gates[index].resolve({ text: '译文' });
    }
    await expect(large).resolves.toEqual(['译甲', '译乙']);
    await expect(short).resolves.toEqual(['译丙']);
    expect(peak()).toBe(2);
    expect(createPiAiCompletion).toHaveBeenCalledTimes(6);
  });

  it('缓存写入尚未结束时仍能根据空闲请求容量继续供料', async () => {
    const save = deferred<void>();
    const cache = {
      get: vi.fn(async () => undefined),
      set: vi.fn(() => save.promise),
    };
    const translator = await createTranslator({
      kind: 'openai',
      endpoint: 'https://example.test',
      key: 'key',
      model: 'model',
      requestConcurrency: 1,
      segmentLength: 1,
      cache,
      promptBuilder: {
        build: () => [],
        parseAnswer: (_answer, source) => source.map(() => '译文'),
      },
    });
    const scheduler = new TranslationScheduler();
    schedulers.push(scheduler);
    scheduler.register(translator);
    const result = scheduler.submit({ lines: ['甲', '乙'] });
    await vi.waitFor(() => expect(cache.set).toHaveBeenCalledTimes(2));
    const next = scheduler.reserveInput()!.submit({ lines: ['下一章'] });
    await vi.waitFor(() => expect(cache.set).toHaveBeenCalledTimes(3));
    save.resolve();
    await expect(result).resolves.toEqual(['译文', '译文']);
    await expect(next).resolves.toEqual(['译文']);
  });
});
