import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { effectScope, ref } from 'vue';
import type { EffectScope } from 'vue';
import type * as Vue from 'vue';
import type * as TranslatorModule from '@auto-novel/translator';
import type { Translator } from '@auto-novel/translator';

import type {
  PreparedUnit,
  TranslationTask,
} from '../src/domain/translator/tasks/task';
import { useWorkspaceRuntime } from '../src/pages/workspace/useWorkspaceRuntime';

const mocks = vi.hoisted(() => ({
  appendLog: vi.fn(),
  store: null as unknown,
  tasks: new Map<string, TranslationTask>(),
  translate: null as Translator['translate'] | null,
  clearCache: vi.fn<(storeName: string) => Promise<void>>(),
}));

vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof Vue>();
  return { ...vue, onUnmounted: vue.onScopeDispose };
});
vi.mock('@/stores', () => ({ useWorkspaceStore: () => mocks.store }));
vi.mock('@novelia/web-kit', () => ({
  Toast: { error: vi.fn(), info: vi.fn() },
}));
vi.mock('@/domain/translator/segment-cache', () => ({
  IndexedDbSegmentCache: class {
    constructor(readonly storeName: string) {}
    clear() {
      return mocks.clearCache(this.storeName);
    }
  },
}));
vi.mock('@/domain/translator/tasks/create-task', () => ({
  createTranslationTask: (desc: string) => mocks.tasks.get(desc),
}));
vi.mock('@/model/Translator', () => ({
  toTranslatorConfig: (_id: string, worker: object) => worker,
}));
vi.mock('@/domain/translator/tasks/task-descriptor', () => ({
  TranslateTaskDescriptor: { parse: (desc: string) => ({ desc, params: {} }) },
}));
vi.mock('@/pages/workspace/useWorkspaceLog', () => ({
  useWorkspaceLog: () => ({
    logs: [],
    appendLog: mocks.appendLog,
    clearLogs: vi.fn(),
  }),
}));
vi.mock('@auto-novel/translator', async (importOriginal) => {
  const actual = await importOriginal<typeof TranslatorModule>();
  return {
    ...actual,
    createTranslator: async (config: { trusted: boolean }) => ({
      trusted: config.trusted,
      translate: (...args: Parameters<Translator['translate']>) =>
        mocks.translate
          ? mocks.translate(...args)
          : Promise.resolve(args[0].lines.map(() => '译文')),
    }),
  };
});

function task(type: TranslationTask['type']) {
  const chapterSave = vi.fn().mockResolvedValue(undefined);
  const metadataSave = vi.fn().mockResolvedValue(undefined);
  return {
    type,
    initialized: false as boolean,
    chapters: [
      {
        kind: 'chapter',
        chapterId: '1',
        title: 'chapter',
        order: 0,
        completed: false,
      },
    ],
    initialize: vi
      .fn<TranslationTask['initialize']>()
      .mockImplementation(async function (this: { initialized: boolean }) {
        this.initialized = true;
      }),
    chapterSave,
    metadataSave,
    prepareUnit: vi
      .fn<TranslationTask['prepareUnit']>()
      .mockImplementation(async (unit) => ({
        lines: [unit.kind === 'metadata' ? '元数据' : '原文'],
        glossary: {},
        save: unit.kind === 'metadata' ? metadataSave : chapterSave,
      })),
    metadataUnit:
      type === 'web' ? { kind: 'metadata', title: '小说信息' } : undefined,
  } satisfies TranslationTask & {
    chapterSave: typeof chapterSave;
    metadataSave: typeof metadataSave;
  };
}

const runtimeScopes: EffectScope[] = [];
afterEach(() => {
  runtimeScopes.splice(0).forEach((scope) => scope.stop());
  mocks.translate = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createRuntime(translatorId: 'sakura' | 'gpt' = 'sakura') {
  const scope = effectScope();
  runtimeScopes.push(scope);
  return scope.run(() => useWorkspaceRuntime(translatorId))!;
}

function setup(
  tasks: Record<string, TranslationTask>,
  workers = [{ id: 'trusted', trusted: true }],
) {
  mocks.tasks = new Map(Object.entries(tasks));
  const store = {
    ref: ref({
      jobs: Object.keys(tasks).map((name) => ({
        task: name,
        description: name,
        createAt: 1,
      })),
      workers,
    }),
    deleteJob: (name: string) => {
      store.ref.value.jobs = store.ref.value.jobs.filter(
        (job) => job.task !== name,
      );
    },
  };
  mocks.store = store;
  return { runtime: createRuntime(), store };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function lateSource(save: PreparedUnit['save']): PreparedUnit {
  return { lines: ['迟到原文'], glossary: {}, save };
}

it.each(['sakura', 'gpt'] as const)(
  'clears only the %s workspace cache and propagates failures',
  async (translatorId) => {
    mocks.store = { ref: ref({ jobs: [], workers: [] }) };
    const runtime = createRuntime(translatorId);
    mocks.clearCache.mockReset().mockResolvedValue(undefined);
    await expect(runtime.clearTranslationCache()).resolves.toBeUndefined();
    expect(mocks.clearCache).toHaveBeenCalledExactlyOnceWith(
      `${translatorId}-seg-cache`,
    );
    const error = new Error('cache unavailable');
    mocks.clearCache.mockRejectedValueOnce(error);
    await expect(runtime.clearTranslationCache()).rejects.toBe(error);
  },
);

describe('worker synchronization', () => {
  it('ignores a late startup after another tab deletes the worker', async () => {
    const local = task('local');
    const { runtime, store } = setup({ local });
    const starting = runtime.startWorker('trusted');
    store.ref.value.workers = [];
    await starting;
    expect(runtime.workerStates.value.size).toBe(0);
    expect(local.initialize).not.toHaveBeenCalled();
  });

  it('preserves unchanged IDs and stops renamed workers during translation', async () => {
    const local = task('local');
    const pending = deferred<string[]>();
    const translate = vi
      .fn<Translator['translate']>()
      .mockReturnValue(pending.promise);
    mocks.translate = translate;
    const { runtime, store } = setup({ local });
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(translate).toHaveBeenCalledOnce());
    const signal = translate.mock.calls[0][1].signal;
    store.ref.value.workers = [{ id: 'trusted', trusted: true }];
    expect(signal.aborted).toBe(false);
    store.ref.value.workers = [{ id: 'renamed', trusted: true }];
    expect(signal.aborted).toBe(true);
    expect(runtime.workerStates.value.size).toBe(0);
    pending.resolve(['迟到译文']);
  });
});

describe('task disposal and replacement', () => {
  it('cancels initialization on disposal without loading the next task', async () => {
    const first = task('local');
    const next = task('local');
    const pending = deferred<void>();
    first.initialize.mockReturnValueOnce(pending.promise);
    const { runtime } = setup({ first, next });
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(first.initialize).toHaveBeenCalledOnce());
    const signal = first.initialize.mock.calls[0][0].signal;
    runtimeScopes.pop()!.stop();
    expect(signal.aborted).toBe(true);
    pending.resolve();
    await pending.promise;
    expect(next.initialize).not.toHaveBeenCalled();
    expect(runtime.taskViews.value.size).toBe(0);
  });

  it('synchronously cancels deleted input and ignores its late source', async () => {
    const old = task('local');
    const next = task('local');
    const pending = deferred<PreparedUnit>();
    old.prepareUnit.mockReturnValueOnce(pending.promise);
    const { runtime } = setup({ old, next });
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(old.prepareUnit).toHaveBeenCalledOnce());
    const signal = old.prepareUnit.mock.calls[0][1].signal;
    runtime.deleteJob('old');
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(next.chapterSave).toHaveBeenCalledOnce());
    pending.resolve(lateSource(old.chapterSave));
    await pending.promise;
    await Promise.resolve();
    expect(old.chapterSave).not.toHaveBeenCalled();
    expect(runtime.taskViews.value.has('old')).toBe(false);
  });

  it('preserves snapshots across sorting but never saves translation from a replaced version', async () => {
    const old = task('local');
    const next = task('local');
    const replacement = task('local');
    const pending = deferred<string[]>();
    mocks.translate = vi
      .fn<Translator['translate']>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(['译文']);
    const { runtime, store } = setup({ old, next });
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
    const signal = old.prepareUnit.mock.calls[0][1].signal;
    const state = runtime.taskViews.value.get('old')?.state;
    store.ref.value.jobs = store.ref.value.jobs
      .map((job) => ({ ...job }))
      .reverse();
    expect(signal.aborted).toBe(false);
    expect(runtime.taskViews.value.get('old')?.state).toBe(state);
    mocks.tasks.set('old', replacement);
    store.ref.value.jobs.find((job) => job.task === 'old')!.createAt = 2;
    expect(signal.aborted).toBe(true);
    pending.resolve(['迟到译文']);
    await vi.waitFor(() =>
      expect(replacement.chapterSave).toHaveBeenCalledOnce(),
    );
    await vi.waitFor(() => expect(next.chapterSave).toHaveBeenCalledOnce());
    expect(old.chapterSave).not.toHaveBeenCalled();
  });
});

describe('save settlement', () => {
  it.each(['stop', 'external deletion'] as const)(
    'keeps the save signal cancellable after translation settles (%s)',
    async (action) => {
      const local = task('local');
      let saveSignal!: AbortSignal;
      local.prepareUnit.mockImplementation(async (_unit, context) => ({
        lines: ['原文'],
        glossary: {},
        save: local.chapterSave.mockImplementation(() => {
          saveSignal = context.signal;
          return new Promise<void>((_resolve, reject) => {
            saveSignal.addEventListener(
              'abort',
              () => reject(saveSignal.reason),
              { once: true },
            );
          });
        }),
      }));
      const { runtime, store } = setup({ local });
      await runtime.startWorker('trusted');
      await vi.waitFor(() => expect(local.chapterSave).toHaveBeenCalledOnce());
      expect(saveSignal.aborted).toBe(false);
      if (action === 'stop') runtime.stopWorker('trusted');
      else store.ref.value.jobs = [];
      expect(saveSignal.aborted).toBe(true);
      if (action === 'stop') {
        await vi.waitFor(() =>
          expect(
            runtime.taskViews.value.get('local')?.state?.chapters[0].status,
          ).toBe('pending'),
        );
        expect(store.ref.value.jobs[0]).not.toHaveProperty('finishAt');
      } else {
        expect(runtime.taskViews.value.has('local')).toBe(false);
      }
    },
  );

  it('bounds unsettled slow saves at 128 units and resumes when one settles', async () => {
    const local = task('local');
    local.chapters = Array.from({ length: 130 }, (_, index) => ({
      ...local.chapters[0],
      chapterId: String(index + 1),
      order: index,
    }));
    const saves = local.chapters.map(() => deferred<void>());
    local.prepareUnit.mockImplementation(async (unit) => {
      if (unit.kind !== 'chapter') throw new Error('unexpected metadata');
      return {
        lines: ['原文'],
        glossary: {},
        save: local.chapterSave.mockImplementationOnce(
          () => saves[Number(unit.chapterId) - 1].promise,
        ),
      };
    });
    const { runtime, store } = setup({ local });
    await runtime.startWorker('trusted');
    await vi.waitFor(() =>
      expect(local.chapterSave).toHaveBeenCalledTimes(128),
    );
    runtime.runProcessLoop();
    expect(local.prepareUnit).toHaveBeenCalledTimes(128);
    expect(store.ref.value.jobs[0]).not.toHaveProperty('finishAt');
    saves[0].resolve();
    await vi.waitFor(() =>
      expect(local.chapterSave).toHaveBeenCalledTimes(129),
    );
    expect(local.prepareUnit).toHaveBeenCalledTimes(129);
    saves.forEach((save) => save.resolve());
    await vi.waitFor(() =>
      expect(store.ref.value.jobs[0]).toHaveProperty('finishAt'),
    );
    expect(local.chapterSave).toHaveBeenCalledTimes(130);
  });
});

describe('whole-chapter trusted scheduling', () => {
  it('assigns an entire chapter once and allows untrusted local work during a blocked remote chapter', async () => {
    const remote = task('wenku');
    const local = task('local');
    const remoteLines = Array(4).fill(`remote:${'あ'.repeat(500)}`);
    remote.prepareUnit.mockResolvedValue({
      lines: remoteLines,
      glossary: {},
      save: remote.chapterSave,
    });
    local.prepareUnit.mockResolvedValue({
      lines: ['local'],
      glossary: {},
      save: local.chapterSave,
    });
    const pending = deferred<void>();
    const started: string[][] = [];
    mocks.translate = vi.fn<Translator['translate']>(async ({ lines }) => {
      started.push([...lines]);
      if (lines[0].startsWith('remote:')) await pending.promise;
      return lines.map(() => '译文');
    });
    const { runtime } = setup({ remote, local }, [
      { id: 'trusted', trusted: true },
      { id: 'untrusted', trusted: false },
    ]);
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(started).toEqual([remoteLines]));
    await runtime.startWorker('untrusted');
    await vi.waitFor(() => expect(local.chapterSave).toHaveBeenCalledOnce());
    expect(remote.chapterSave).not.toHaveBeenCalled();
    expect(started).toEqual([remoteLines, ['local']]);
    pending.resolve();
    await vi.waitFor(() => expect(remote.chapterSave).toHaveBeenCalledOnce());
    expect(remote.prepareUnit).toHaveBeenCalledOnce();
    expect(local.prepareUnit).toHaveBeenCalledOnce();
    expect(mocks.translate).toHaveBeenCalledTimes(2);
  });

  it('skips remote initialization for untrusted workers and resumes it when trusted capacity appears', async () => {
    const remote = task('web');
    const local = task('local');
    const { runtime } = setup({ remote, local }, [
      { id: 'untrusted', trusted: false },
      { id: 'trusted', trusted: true },
    ]);
    await runtime.startWorker('untrusted');
    await vi.waitFor(() => expect(local.chapterSave).toHaveBeenCalledOnce());
    expect(remote.initialize).not.toHaveBeenCalled();
    expect(remote.prepareUnit).not.toHaveBeenCalled();
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(remote.chapterSave).toHaveBeenCalledOnce());
    expect(remote.metadataSave).toHaveBeenCalledOnce();
    expect(remote.initialize).toHaveBeenCalledOnce();
  });

  it('releases an uncancellable preparation after stopping the last trusted worker', async () => {
    const remote = task('wenku');
    const local = task('local');
    const pending = deferred<PreparedUnit>();
    remote.prepareUnit.mockReturnValueOnce(pending.promise);
    const { runtime } = setup({ remote, local }, [
      { id: 'trusted', trusted: true },
      { id: 'untrusted', trusted: false },
    ]);
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(remote.prepareUnit).toHaveBeenCalledOnce());
    await runtime.startWorker('untrusted');
    runtime.stopWorker('trusted');
    await vi.waitFor(() => expect(local.chapterSave).toHaveBeenCalledOnce());
    expect(
      runtime.taskViews.value.get('remote')?.state?.chapters[0].status,
    ).toBe('pending');
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(remote.chapterSave).toHaveBeenCalledOnce());
    pending.resolve(lateSource(remote.chapterSave));
    await pending.promise;
    await Promise.resolve();
    expect(remote.chapterSave).toHaveBeenCalledOnce();
    expect(remote.prepareUnit).toHaveBeenCalledTimes(2);
  });

  it('does not upload a late translation after its worker stops, and retries once', async () => {
    const remote = task('web');
    remote.chapters = [];
    const pending = deferred<string[]>();
    mocks.translate = vi
      .fn<Translator['translate']>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(['译文']);
    const { runtime, store } = setup({ remote });
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(mocks.translate).toHaveBeenCalledOnce());
    runtime.stopWorker('trusted');
    pending.resolve(['迟到译文']);
    await vi.waitFor(() =>
      expect(
        runtime.taskViews.value.get('remote')?.state?.metadataUnit?.status,
      ).toBe('pending'),
    );
    expect(remote.metadataSave).not.toHaveBeenCalled();
    expect(store.ref.value.jobs[0]).not.toHaveProperty('finishAt');
    await runtime.startWorker('trusted');
    await vi.waitFor(() =>
      expect(store.ref.value.jobs[0]).toHaveProperty('finishAt'),
    );
    expect(remote.metadataSave).toHaveBeenCalledOnce();
    expect(remote.initialize).toHaveBeenCalledOnce();
    expect(remote.prepareUnit).toHaveBeenCalledTimes(2);
  });
});

describe('timeouts and retry', () => {
  it('requires manual retry when the translator aborts without cancellation', async () => {
    const local = task('local');
    mocks.translate = vi
      .fn<Translator['translate']>()
      .mockRejectedValueOnce(new DOMException('服务中断', 'AbortError'))
      .mockResolvedValue(['译文']);
    const { runtime } = setup({ local });
    await runtime.startWorker('trusted');
    await vi.waitFor(() =>
      expect(
        runtime.taskViews.value.get('local')?.state?.chapters[0].status,
      ).toBe('error'),
    );
    expect(mocks.translate).toHaveBeenCalledOnce();
    expect(local.chapterSave).not.toHaveBeenCalled();

    runtime.retryTask('local');
    await vi.waitFor(() => expect(local.chapterSave).toHaveBeenCalledOnce());
    expect(mocks.translate).toHaveBeenCalledTimes(2);
  });

  it('releases a timed-out source reservation and ignores its late result', async () => {
    vi.useFakeTimers();
    const blocked = task('local');
    const healthy = task('local');
    const pending = deferred<PreparedUnit>();
    blocked.prepareUnit.mockReturnValueOnce(pending.promise);
    const { runtime, store } = setup({ blocked, healthy });
    await runtime.startWorker('trusted');
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked.prepareUnit).toHaveBeenCalledOnce();
    expect(healthy.prepareUnit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(
      runtime.taskViews.value.get('blocked')?.state?.chapters[0].status,
    ).toBe('error');
    expect(blocked.prepareUnit.mock.calls[0][1].signal.aborted).toBe(true);
    expect(healthy.chapterSave).toHaveBeenCalledOnce();
    expect(store.ref.value.jobs[1]).toHaveProperty('finishAt');
    pending.resolve(lateSource(blocked.chapterSave));
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked.chapterSave).not.toHaveBeenCalled();
  });

  it('keeps translation failures retryable without repeating successful chapters', async () => {
    const web = task('web');
    const next = task('local');
    mocks.translate = vi.fn<Translator['translate']>(async ({ lines }) => {
      if (lines[0] === '元数据') throw new Error('metadata failed');
      return ['译文'];
    });
    const { runtime, store } = setup({ web, next });
    await runtime.startWorker('trusted');
    await vi.waitFor(() => expect(next.chapterSave).toHaveBeenCalledOnce());
    expect(web.chapterSave).toHaveBeenCalledOnce();
    expect(web.metadataSave).not.toHaveBeenCalled();
    expect(
      runtime.taskViews.value.get('web')?.state?.metadataUnit?.status,
    ).toBe('error');
    expect(store.ref.value.jobs[0]).not.toHaveProperty('finishAt');
    mocks.translate = vi
      .fn<Translator['translate']>()
      .mockResolvedValue(['译文']);
    runtime.retryTask('web');
    await vi.waitFor(() =>
      expect(store.ref.value.jobs[0]).toHaveProperty('finishAt'),
    );
    expect(web.metadataSave).toHaveBeenCalledOnce();
    expect(web.chapterSave).toHaveBeenCalledOnce();
    expect(next.chapterSave).toHaveBeenCalledOnce();
  });

  it('marks initialization timeouts failed and continues later tasks', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocked = task('local');
    const next = task('local');
    const pending = deferred<void>();
    blocked.initialize.mockReturnValueOnce(pending.promise);
    const { runtime } = setup({ blocked, next });
    await runtime.startWorker('trusted');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(
      runtime.taskViews.value.get('blocked')?.initializationError,
    ).toContain('超时');
    expect(next.chapterSave).toHaveBeenCalledOnce();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked.chapterSave).not.toHaveBeenCalled();
  });

  it('retries initialization failure and clears its error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = task('local');
    failed.initialize.mockRejectedValueOnce(new Error('目录加载失败'));
    const { runtime } = setup({ failed });
    await runtime.startWorker('trusted');
    await vi.waitFor(() =>
      expect(runtime.taskViews.value.get('failed')?.initializationError).toBe(
        '目录加载失败',
      ),
    );
    runtime.retryTask('failed');
    await vi.waitFor(() => expect(failed.chapterSave).toHaveBeenCalledOnce());
    expect(
      runtime.taskViews.value.get('failed')?.initializationError,
    ).toBeUndefined();
  });
});
