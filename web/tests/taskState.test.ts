import { describe, expect, it } from 'vite-plus/test';
import { computed, isReadonly, reactive } from 'vue';

import {
  TaskState,
  UnitDetailState,
} from '../src/domain/translator/task-state';

function createDetail(lines: string[]) {
  const state = new UnitDetailState('chapter');
  state.initialize(lines);
  return state;
}

describe('TaskState initialization', () => {
  const chapter = {
    kind: 'chapter',
    chapterId: '1',
    title: 'Chapter',
    order: 0,
    completed: false,
  } as const;
  const metadataUnit = Object.freeze({
    kind: 'metadata' as const,
    title: '小说信息',
  });

  it('exposes read-only views that follow status changes and retries', () => {
    const state = reactive(new TaskState());
    state.initialize([chapter], metadataUnit);
    const current = computed(() => state.chapters[0].status);
    expect(current.value).toBe('pending');
    for (const view of [
      state.chapters,
      state.units,
      state.chapters[0],
      state.metadataUnit,
      state.getUnit('1'),
      state.nextPendingUnit(),
      state.translating,
      state.unitDetails,
    ]) {
      expect(isReadonly(view)).toBe(true);
    }

    state.updateStatus(state.metadataUnit!.chapterId, 'done');
    state.updateStatus('1', 'error');
    expect(current.value).toBe('error');
    expect(isReadonly(state.visibleUnits[0])).toBe(true);
    expect(state.nextPendingUnit()).toBeUndefined();
    state.resetFailedUnits();
    expect(state.nextPendingUnit()).toBe(state.chapters[0]);
    state.updateStatus('1', 'done');
    expect(current.value).toBe('done');
    expect(state.complete).toBe(true);
  });

  it('initializes chapters and metadata together and resets stale segment state', () => {
    const state = new TaskState();
    expect(state.initialized).toBe(false);
    state.initialize([chapter], metadataUnit);
    expect(state.initialized).toBe(true);
    expect(state.chapters[0].status).toBe('pending');
    expect(state.units.map((unit) => unit.kind)).toEqual([
      'metadata',
      'chapter',
    ]);
    state.getUnitDetails(state.metadataUnit!.chapterId);
    state.updateStatus(state.metadataUnit!.chapterId, 'error');
    expect(state.progress).toEqual({ finished: 0, error: 0, total: 1 });
    state.updateStatus('1', 'error');
    expect(state.progress).toEqual({ finished: 0, error: 1, total: 1 });
    state.initialize([]);
    expect(state.units).toEqual([]);
    expect(state.unitDetails.size).toBe(0);
    expect(state.progress).toEqual({ finished: 0, error: 0, total: 0 });
  });
});

describe('range translation previews', () => {
  it('preserves original lines and sorts out-of-order updates without inventing progress', () => {
    const state = createDetail(['a', 'b', 'c', 'd', 'e']);
    state.onUpdate({
      start: 3,
      end: 5,
      status: 'completed',
      lines: ['丁', '戊'],
    });
    state.onUpdate({
      start: 1,
      end: 2,
      status: 'failed',
      error: { message: '失败' },
    });
    expect(
      state.segments.map(({ start, end, status }) => [start, end, status]),
    ).toEqual([
      [0, 1, 'pending'],
      [1, 2, 'error'],
      [2, 3, 'pending'],
      [3, 5, 'done'],
    ]);
    expect(state.segments.flatMap((segment) => segment.lines)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(state.getSegmentError(1)).toBe('失败');
    expect(state.completedCount).toBe(1);
    expect(state.errorCount).toBe(1);
    expect(state.progress).toBe(0);

    state.onProgress(60);
    state.onAbort();
    expect(state.phase).toBe('queued');
    expect(state.progress).toBe(60);
    expect(state.segments[3]!.translatedLines).toEqual(['丁', '戊']);
  });

  it('replaces overlapping ranges and retains unaffected translations', () => {
    const state = createDetail(['a', 'b', 'c', 'd']);
    state.onUpdate({
      start: 0,
      end: 4,
      status: 'completed',
      lines: ['甲', '乙', '丙', '丁'],
    });
    state.onUpdate({
      start: 1,
      end: 3,
      status: 'failed',
      error: 'retry failed',
    });
    expect(state.segments.map((segment) => segment.translatedLines)).toEqual([
      ['甲'],
      [],
      ['丁'],
    ]);
    state.onUpdate({
      start: 1,
      end: 3,
      status: 'completed',
      lines: ['新乙', '新丙'],
    });
    expect(
      state.segments.flatMap((segment) => segment.translatedLines),
    ).toEqual(['甲', '新乙', '新丙', '丁']);
    expect(state.errorCount).toBe(0);
    state.onUpdate({ start: -1, end: 2, status: 'failed', error: 'invalid' });
    expect(state.errorCount).toBe(0);
  });
});

describe('preview lifecycle', () => {
  it('releases preview text when saved, including references held by the dialog', () => {
    const task = new TaskState();
    task.initialize([
      {
        kind: 'chapter',
        chapterId: 'chapter',
        title: 'title',
        order: 1,
        completed: false,
      },
    ]);
    const state = task.getUnitDetails('chapter')!;
    state.initialize(['a', 'b', 'c', 'd']);
    state.onUpdate({
      start: 2,
      end: 4,
      status: 'completed',
      lines: ['丙', '丁'],
    });
    expect(state.segments).toHaveLength(2);
    expect(task.isPausedUnit(task.chapters[0]!)).toBe(true);
    task.updateStatus('chapter', 'done');
    expect(state.segments).toEqual([]);
    expect(state.ready).toBe(false);
    expect(task.unitDetails.size).toBe(0);
  });

  it('resets reused and empty previews independently of translation start', () => {
    const state = createDetail(['old']);
    state.markSaving();
    state.errorMessage = 'old error';
    state.initialize([]);
    expect(state.ready).toBe(true);
    expect(state.segments).toEqual([]);
    expect(state.phase).toBe('queued');
    expect(state.progress).toBe(0);
    expect(state.errorMessage).toBeUndefined();
  });

  it('shows the final result while saving even without incremental updates', () => {
    const state = createDetail(['a', 'b']);
    state.markSaving(['甲', '乙']);
    expect(state.phase).toBe('saving');
    expect(state.progress).toBe(100);
    expect(state.segments[0]?.translatedLines).toEqual(['甲', '乙']);
    expect(state.segments[0]?.status).toBe('done');
  });
});
