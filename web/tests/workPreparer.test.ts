import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { WorkPreparer } from '../src/domain/translator/prepare-work';
import type {
  TranslationTask,
  TaskMetadataUnit,
} from '../src/domain/translator/tasks/task';
import {
  UnitDetailState,
  TaskState,
  type UnitStatus,
} from '../src/domain/translator/task-state';

function createTask(type: TranslationTask['type']) {
  const save = vi.fn().mockResolvedValue(undefined);
  return {
    type,
    initialized: true as boolean,
    chapters: [
      {
        kind: 'chapter' as const,
        chapterId: '1',
        title: 'Chapter',
        order: 0,
        completed: false as boolean,
      },
    ],
    initialize: vi.fn(),
    prepareUnit: vi.fn<TranslationTask['prepareUnit']>().mockResolvedValue({
      lines: ['原文'],
      glossary: {},
      save,
    }),
    save,
  } satisfies TranslationTask & { save: typeof save };
}

function createTracker(task: TranslationTask) {
  const state = new TaskState();
  state.initialize(task.chapters, task.metadataUnit);
  return {
    state,
    onUnitStatus: vi.fn((id: string, status: UnitStatus) =>
      state.updateStatus(id, status),
    ),
    onLog: vi.fn(),
  };
}

function createMetadataTask(lines = ['原文标题']) {
  const metadataUnit: TaskMetadataUnit = {
    kind: 'metadata',
    title: '小说信息',
  };
  const save = vi.fn().mockResolvedValue(undefined);
  return {
    ...createTask('web'),
    metadataUnit,
    prepareUnit: vi
      .fn()
      .mockResolvedValue({ lines, glossary: { 原文: '译文' }, save }),
    save,
  };
}

describe('metadata translation units', () => {
  it('shares the translation/save lifecycle without fetching chapters or changing chapter progress', async () => {
    const task = createMetadataTask();
    const tracker = createTracker(task);
    const work = await new WorkPreparer(task).prepareUnit(
      tracker.state.metadataUnit!,
      tracker,
      new AbortController().signal,
    );
    expect(work?.input).toMatchObject({
      lines: ['原文标题'],
      glossary: { 原文: '译文' },
      trustedOnly: true,
    });
    expect(task.prepareUnit).toHaveBeenCalledWith(
      { kind: 'metadata' },
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onLog: expect.any(Function),
      }),
    );
    expect(tracker.state.metadataUnit?.status).toBe('translating');
    await work!.complete(['译文标题']);
    expect(task.save).toHaveBeenCalledWith(['译文标题']);
    expect(tracker.state.metadataUnit?.status).toBe('done');
    expect(tracker.state.progress).toEqual({ finished: 0, error: 0, total: 1 });
  });
});

describe('WorkPreparer prepared units', () => {
  it('marks a successful save done even when stopped immediately after saving', async () => {
    const task = createTask('local');
    const tracker = createTracker(task);
    const controller = new AbortController();
    task.save.mockImplementation(async () => {
      controller.abort();
    });
    const work = await new WorkPreparer(task).prepareUnit(
      tracker.state.chapters[0],
      tracker,
      controller.signal,
    );
    await expect(work!.complete(['译文'])).resolves.toBeUndefined();
    expect(task.save).toHaveBeenCalledWith(['译文']);
    expect(tracker.onUnitStatus).toHaveBeenLastCalledWith('1', 'done');
    expect(tracker.state.progress).toEqual({ finished: 1, error: 0, total: 1 });
  });

  it('forwards whole-chapter progress and range previews before the save settles', async () => {
    const task = createTask('local');
    const tracker = createTracker(task);
    const segmentTracker = tracker.state.getUnitDetails('1')!;
    let finishSave!: () => void;
    task.save.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    const work = await new WorkPreparer(task).prepareUnit(
      tracker.state.chapters[0],
      { ...tracker, segmentTracker },
      new AbortController().signal,
    );
    expect(segmentTracker.ready).toBe(true);
    work!.input.onProgress!(75);
    work!.input.onUpdate!({
      start: 0,
      end: 1,
      status: 'completed',
      lines: ['译文'],
    });
    expect(segmentTracker.progress).toBe(75);
    expect(segmentTracker.segments[0].translatedLines).toEqual(['译文']);
    const saving = work!.complete(['译文']);
    expect(segmentTracker.phase).toBe('saving');
    expect(tracker.state.chapters[0].status).toBe('translating');
    finishSave();
    await saving;
    expect(tracker.state.chapters[0].status).toBe('done');
  });

  it.each(['chapter', 'metadata'] as const)(
    'saves empty %s units directly without submitting scheduler input',
    async (kind) => {
      const task = createMetadataTask([]);
      const tracker = createTracker(task);
      const unit =
        kind === 'chapter'
          ? tracker.state.chapters[0]
          : tracker.state.metadataUnit!;
      const segmentTracker = new UnitDetailState(unit.chapterId);
      const work = await new WorkPreparer(task).prepareUnit(
        unit,
        { ...tracker, segmentTracker },
        new AbortController().signal,
      );
      expect(work).toBeUndefined();
      expect(task.save).toHaveBeenCalledWith([]);
      expect(unit.status).toBe('done');
      expect(segmentTracker.ready).toBe(true);
      expect(segmentTracker.segments).toEqual([]);
      expect(tracker.state.progress).toEqual({
        finished: kind === 'chapter' ? 1 : 0,
        error: 0,
        total: 1,
      });
    },
  );

  it('passes task-provided history to the translator', async () => {
    const task = createTask('local');
    const history = {
      lines: ['原文'],
      translatedLines: ['旧译文'],
      glossary: {},
    };
    task.prepareUnit.mockResolvedValue({
      lines: ['原文'],
      glossary: {},
      history,
      save: task.save,
    });
    const tracker = createTracker(task);
    const work = await new WorkPreparer(task).prepareUnit(
      tracker.state.chapters[0],
      tracker,
      new AbortController().signal,
    );
    expect(work?.input.history).toEqual(history);
  });
});

describe('WorkPreparer preparation timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['resolve', 'reject'] as const)(
    'times out only the child and ignores late %s and logs',
    async (outcome) => {
      vi.useFakeTimers();
      const task = createTask('local');
      let resolvePreparation!: (
        value: Awaited<ReturnType<TranslationTask['prepareUnit']>>,
      ) => void;
      let rejectPreparation!: (error: unknown) => void;
      task.prepareUnit.mockReturnValue(
        new Promise((resolve, reject) => {
          resolvePreparation = resolve;
          rejectPreparation = reject;
        }),
      );
      const controller = new AbortController();
      const tracker = createTracker(task);
      const segmentTracker = new UnitDetailState('1');
      const preparing = new WorkPreparer(task).prepareUnit(
        tracker.state.chapters[0],
        { ...tracker, segmentTracker },
        controller.signal,
      );
      const context = task.prepareUnit.mock.calls[0][1];
      await vi.advanceTimersByTimeAsync(119_999);
      expect(context.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(preparing).resolves.toBeUndefined();
      expect(context.signal.aborted).toBe(true);
      expect(controller.signal.aborted).toBe(false);
      expect(tracker.state.chapters[0].status).toBe('error');
      expect(segmentTracker.errorMessage).toContain('获取原文超时');
      const logCount = tracker.onLog.mock.calls.length;
      context.onLog('迟到日志');
      if (outcome === 'resolve') {
        resolvePreparation({ lines: [], glossary: {}, save: task.save });
      } else {
        rejectPreparation(new Error('迟到失败'));
      }
      await vi.runAllTimersAsync();
      expect(task.save).not.toHaveBeenCalled();
      expect(tracker.onLog).toHaveBeenCalledTimes(logCount);
      expect(tracker.state.chapters[0].status).toBe('error');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('clears the preparation deadline but forwards parent cancellation through saving', async () => {
    vi.useFakeTimers();
    const task = createTask('local');
    task.save.mockImplementation(() => {
      const { signal } = task.prepareUnit.mock.calls[0][1];
      return new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const controller = new AbortController();
    const tracker = createTracker(task);
    const work = await new WorkPreparer(task, {
      preparationTimeoutMs: 50,
    }).prepareUnit(tracker.state.chapters[0], tracker, controller.signal);
    const childSignal = task.prepareUnit.mock.calls[0][1].signal;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(childSignal.aborted).toBe(false);
    expect(tracker.state.chapters[0].status).toBe('translating');
    const saving = work!.complete(['译文']);
    expect(task.save).toHaveBeenCalledWith(['译文']);
    await vi.advanceTimersByTimeAsync(100);
    expect(childSignal.aborted).toBe(false);
    controller.abort();
    expect(childSignal.aborted).toBe(true);
    await expect(saving).rejects.toBe(controller.signal.reason);
    // 调用侧在保存因取消而失败时结算取消。
    work!.abort();
    expect(tracker.state.chapters[0].status).toBe('pending');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns cancelled preparation to pending without leaving a timeout', async () => {
    vi.useFakeTimers();
    const task = createTask('local');
    task.prepareUnit.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const tracker = createTracker(task);
    const segmentTracker = new UnitDetailState('1');
    const preparing = new WorkPreparer(task, {
      preparationTimeoutMs: 50,
    }).prepareUnit(
      tracker.state.chapters[0],
      { ...tracker, segmentTracker },
      controller.signal,
    );
    const childSignal = task.prepareUnit.mock.calls[0][1].signal;
    controller.abort();
    await expect(preparing).resolves.toBeUndefined();
    expect(childSignal.aborted).toBe(true);
    expect(tracker.state.chapters[0].status).toBe('pending');
    expect(segmentTracker.errorMessage).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    const logCount = tracker.onLog.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(tracker.onLog).toHaveBeenCalledTimes(logCount);
    expect(tracker.state.chapters[0].status).toBe('pending');
    expect(task.save).not.toHaveBeenCalled();
  });
});

describe('WorkPreparer preparation boundaries', () => {
  it('keeps colliding UI keys independent and dispatches only clean identities', async () => {
    const task = createMetadataTask();
    task.chapters[0].chapterId = '\u0000metadata';
    const tracker = createTracker(task);
    expect(tracker.state.metadataUnit!.chapterId).not.toBe('\u0000metadata');
    const preparer = new WorkPreparer(task);
    const signal = new AbortController().signal;
    const chapterWork = await preparer.prepareUnit(
      tracker.state.chapters[0],
      tracker,
      signal,
    );
    const metadataWork = await preparer.prepareUnit(
      tracker.state.metadataUnit!,
      tracker,
      signal,
    );
    expect(task.prepareUnit.mock.calls.map(([unit]) => unit)).toEqual([
      { kind: 'chapter', chapterId: '\u0000metadata' },
      { kind: 'metadata' },
    ]);
    await chapterWork!.complete(['章节译文']);
    expect(tracker.state.metadataUnit?.status).toBe('translating');
    expect(tracker.state.progress).toEqual({ finished: 1, error: 0, total: 1 });
    await metadataWork!.complete(['元数据译文']);
    expect(tracker.state.metadataUnit?.status).toBe('done');
    expect(tracker.state.progress).toEqual({ finished: 1, error: 0, total: 1 });
  });

  it('rejects an already-aborted execution before preparing input', async () => {
    const task = createTask('local');
    const tracker = createTracker(task);
    const controller = new AbortController();
    controller.abort();
    const work = await new WorkPreparer(task).prepareUnit(
      tracker.state.chapters[0],
      tracker,
      controller.signal,
    );
    expect(work).toBeUndefined();
    expect(task.prepareUnit).not.toHaveBeenCalled();
    expect(tracker.onUnitStatus).toHaveBeenLastCalledWith('1', 'pending');
  });
});
