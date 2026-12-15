import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createTranslator, type TranslationExecution } from '../../../src';
import {
  translateChapter,
  type ChapterInput,
} from '../../../src/executor/chapter/translate';
import { chapterPresets } from '../../../src/metadata';
import { translatorLoads } from '../../../src/executor';
import { TranslationScheduler } from '../../../src/scheduler';
import { deferred } from '../../helpers';

vi.mock('../../../src/executor/chapter/translate', () => ({
  translateChapter: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const create = (requestConcurrency = 1) =>
  createTranslator({
    kind: 'openai',
    strategy: 'chapter',
    preset: chapterPresets[0].models[0],
    key: 'key',
    requestConcurrency,
  });
const execution = (
  controller = new AbortController(),
): TranslationExecution => ({
  signal: controller.signal,
  onProgress: vi.fn(),
  onUpdate: vi.fn(),
});
const batch = { index: 0, start: 0, end: 2 };

it('factory creates a trusted, load-aware translator and validates concurrency', async () => {
  const translator = await create(2);
  expect(translator.trusted).toBe(true);
  const load = translatorLoads.get(translator)!;
  expect(load.concurrency).toBe(2);
  expect(load.pending).toBe(0);
  expect(load.estimate({ lines: Array(100).fill('source') })).toBe(1);
  for (const value of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => create(value)).toThrow(RangeError);
  }
});

it('maps batches into range updates and progress without mutating the source', async () => {
  const source = Object.freeze(['source', '', 'next']);
  const callbacks = execution();
  let input!: ChapterInput;
  vi.mocked(translateChapter).mockImplementationOnce(async (options) => {
    input = options;
    expect(options.source).toEqual(source);
    expect(options.source).not.toBe(source);
    expect(options.glossary).toEqual({ source: 'translation' });
    options.onBatchStart?.(batch);
    options.onBatchComplete?.(batch, ['translation', '']);
    return ['translation', '', 'next translation'];
  });
  const translator = await create();
  await expect(
    translator.translate(
      { lines: source, glossary: { source: 'translation' } },
      callbacks,
    ),
  ).resolves.toEqual(['translation', '', 'next translation']);
  expect(vi.mocked(callbacks.onProgress).mock.calls).toEqual([
    [0],
    [(2 / 3) * 100],
    [100],
  ]);
  expect(callbacks.onUpdate).toHaveBeenCalledExactlyOnceWith({
    start: 0,
    end: 2,
    status: 'completed',
    lines: ['translation', ''],
  });
  input.onBatchComplete?.(batch, ['late']);
  expect(callbacks.onUpdate).toHaveBeenCalledOnce();
  expect(callbacks.onProgress).toHaveBeenCalledTimes(3);
});

it('reports the failed batch range', async () => {
  const callbacks = execution();
  const error = new Error('failed');
  vi.mocked(translateChapter).mockImplementationOnce(async (input) => {
    input.onBatchStart?.(batch);
    throw error;
  });
  const translator = await create();
  await expect(
    translator.translate({ lines: ['source', 'next'] }, callbacks),
  ).rejects.toBe(error);
  expect(callbacks.onUpdate).toHaveBeenCalledExactlyOnceWith({
    start: 0,
    end: 2,
    status: 'failed',
    error,
  });
});

it('enforces shared direct-call concurrency, removes cancelled queued work and holds cancelled in-flight slots', async () => {
  const translator = await create(2);
  const load = translatorLoads.get(translator)!;
  const gates = Array.from({ length: 4 }, () => deferred<string[]>());
  const inputs: ChapterInput[] = [];
  vi.mocked(translateChapter).mockImplementation((input) => {
    const index = inputs.push(input) - 1;
    return gates[index].promise;
  });
  const activeController = new AbortController();
  const activeCallbacks = execution(activeController);
  const first = translator.translate({ lines: ['one'] }, activeCallbacks);
  const second = translator.translate({ lines: ['two'] }, execution());
  const queuedController = new AbortController();
  const queued = translator.translate(
    { lines: ['cancelled'] },
    execution(queuedController),
  );
  const fourth = translator.translate({ lines: ['four'] }, execution());
  const firstRejected = first.catch((error: unknown) => error);
  // Install rejection handlers before firing aborts.
  const queuedRejected = queued.catch((error: unknown) => error);
  expect(load.pending).toBe(4);
  await Promise.resolve(); // 负载同步登记，取得槽位后才开始翻译。
  expect(translateChapter).toHaveBeenCalledTimes(2);
  queuedController.abort();
  activeController.abort();
  await expect(queuedRejected).resolves.toBe(queuedController.signal.reason);
  expect(load.pending).toBe(3);
  expect(translateChapter).toHaveBeenCalledTimes(2);
  inputs[0].onBatchComplete?.(batch, ['late']);
  expect(activeCallbacks.onUpdate).not.toHaveBeenCalled();
  expect(activeCallbacks.onProgress).toHaveBeenCalledExactlyOnceWith(0);
  gates[0].resolve(['late']);
  await expect(firstRejected).resolves.toBe(activeController.signal.reason);
  await vi.waitFor(() => expect(translateChapter).toHaveBeenCalledTimes(3));
  expect(activeCallbacks.onUpdate).not.toHaveBeenCalled();
  expect(inputs[2].source).toEqual(['four']);
  gates[1].resolve(['two']);
  gates[2].resolve(['four']);
  await expect(second).resolves.toEqual(['two']);
  await expect(fourth).resolves.toEqual(['four']);
  await vi.waitFor(() => expect(load.pending).toBe(0));
});

it('rejects pre-aborted calls without starting or registering work', async () => {
  const translator = await create();
  const controller = new AbortController();
  controller.abort();
  await expect(
    translator.translate({ lines: ['source'] }, execution(controller)),
  ).rejects.toBe(controller.signal.reason);
  expect(translateChapter).not.toHaveBeenCalled();
  expect(translatorLoads.get(translator)!.pending).toBe(0);
});

it('直接调用和调度器提交共用整章槽位与负载预算', async () => {
  const scheduler = new TranslationScheduler();
  const translator = await create();
  const load = translatorLoads.get(translator)!;
  const firstGate = deferred<string[]>();
  vi.mocked(translateChapter)
    .mockImplementationOnce(() => firstGate.promise)
    .mockResolvedValue(['translation']);
  scheduler.register(translator);
  const first = translator.translate({ lines: ['first'] }, execution());
  const second = scheduler.submit({ lines: ['second'] });
  const third = scheduler.submit({ lines: ['third'] });
  // Scheduler keeps its existing 2C budget; the translator enforces C actual chapters.
  expect(load.pending).toBe(2);
  await Promise.resolve();
  expect(translateChapter).toHaveBeenCalledOnce();
  firstGate.resolve(['first translation']);
  await expect(first).resolves.toEqual(['first translation']);
  await expect(second).resolves.toEqual(['translation']);
  await expect(third).resolves.toEqual(['translation']);
  expect(
    vi.mocked(translateChapter).mock.calls.map(([input]) => input.source),
  ).toEqual([['first'], ['second'], ['third']]);
  scheduler.dispose();
});
