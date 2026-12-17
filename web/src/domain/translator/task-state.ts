import type { TranslationUpdate } from '@auto-novel/translator';
import { readonly, shallowReadonly } from 'vue';
import type { TaskChapter, TaskMetadataUnit } from './tasks/task';

export type UnitStatus = 'pending' | 'translating' | 'done' | 'error';
export type SegmentStatus = 'pending' | 'done' | 'error';

interface MutableUnitState {
  readonly kind: 'chapter' | 'metadata';
  /** UI 跟踪键；元数据键不作为远程章节 ID 使用。 */
  readonly chapterId: string;
  readonly title: string;
  readonly order: number;
  status: UnitStatus;
}

/** 单元状态只能由 TaskState.updateStatus 修改，以同步进度和调度索引。 */
export type UnitState = Readonly<MutableUnitState>;

export interface SegmentState {
  /** 原文行的半开范围 [start, end)。 */
  start: number;
  end: number;
  status: SegmentStatus;
  lines: string[];
  translatedLines: string[];
  error: unknown;
}

/** 翻译器可能抛出任意值，展示时优先取可读消息。 */
const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
};

export class UnitDetailState {
  readonly chapterId: string;
  /** 获取原文、保存译文等单元级错误，与分段翻译错误独立。 */
  errorMessage: string | undefined = undefined;
  segments: SegmentState[] = [];
  /** 是否已取得原文，独立于翻译器是否开始执行。 */
  ready = false;
  phase: 'queued' | 'translating' | 'saving' = 'queued';
  progress = 0;

  get completedCount(): number {
    return this.segments.filter((s) => s.status === 'done').length;
  }
  get errorCount(): number {
    return this.segments.filter((s) => s.status === 'error').length;
  }

  constructor(chapterId: string) {
    this.chapterId = chapterId;
    return reactive(this) as UnitDetailState;
  }

  initialize(lines: readonly string[]): void {
    this.segments = lines.length
      ? [
          {
            start: 0,
            end: lines.length,
            status: 'pending',
            lines: [...lines],
            translatedLines: [],
            error: null,
          },
        ]
      : [];
    this.ready = true;
    this.phase = 'queued';
    this.progress = 0;
    this.errorMessage = undefined;
  }

  onProgress(percent: number): void {
    this.phase = 'translating';
    if (Number.isFinite(percent)) {
      this.progress = Math.min(100, Math.max(0, percent));
    }
  }

  onUpdate(update: TranslationUpdate): void {
    const { start, end } = update;
    const length = this.segments.at(-1)?.end ?? 0;
    if (
      !this.ready ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > length
    )
      return;

    const before: SegmentState[] = [];
    const after: SegmentState[] = [];
    const sourceParts: string[][] = [];
    const slice = (
      segment: SegmentState,
      from: number,
      to: number,
    ): SegmentState => ({
      ...segment,
      start: from,
      end: to,
      lines: segment.lines.slice(from - segment.start, to - segment.start),
      translatedLines: segment.translatedLines.slice(
        from - segment.start,
        to - segment.start,
      ),
    });
    for (const segment of this.segments) {
      if (segment.end <= start) before.push(segment);
      else if (segment.start >= end) after.push(segment);
      else {
        if (segment.start < start) {
          before.push(slice(segment, segment.start, start));
        }
        sourceParts.push(
          segment.lines.slice(
            Math.max(start, segment.start) - segment.start,
            Math.min(end, segment.end) - segment.start,
          ),
        );
        if (segment.end > end) after.push(slice(segment, end, segment.end));
      }
    }
    this.segments = [
      ...before,
      {
        start,
        end,
        lines: sourceParts.flat(),
        status: update.status === 'completed' ? 'done' : 'error',
        translatedLines: update.status === 'completed' ? [...update.lines] : [],
        error: update.status === 'failed' ? update.error : null,
      },
      ...after,
    ];
    this.phase = 'translating';
  }

  markSaving(lines?: readonly string[]): void {
    // 自定义翻译器可以不提供增量事件，保存预览仍以最终成功结果为准。
    if (lines) {
      for (const segment of this.segments) {
        segment.translatedLines = lines.slice(segment.start, segment.end);
        segment.status = 'done';
        segment.error = null;
      }
    }
    this.progress = 100;
    this.phase = 'saving';
  }

  onAbort(): void {
    this.phase = 'queued';
  }

  getSegmentError(segmentOrder: number): string | undefined {
    const segment = this.segments[segmentOrder];
    return segment?.status === 'error'
      ? errorMessage(segment.error)
      : undefined;
  }
}

export class TaskState {
  private chapterList: MutableUnitState[] = [];
  private allUnits: MutableUnitState[] = [];
  private unitIndex = new Map<string, number>();
  private readonly translatingIds = new Set<string>();
  private readonly failed = new Set<string>();
  private finishedChapters = 0;
  private pendingIndex = 0;
  private readonly details = new Map<string, UnitDetailState>();
  private isInitialized = false;

  get initialized(): boolean {
    return this.isInitialized;
  }

  get chapters(): readonly UnitState[] {
    return readonly(this.chapterList);
  }

  get units(): readonly UnitState[] {
    return readonly(this.allUnits);
  }

  get metadataUnit(): UnitState | undefined {
    const first = this.units[0];
    return first?.kind === 'metadata' ? first : undefined;
  }

  get unitDetails(): ReadonlyMap<string, UnitDetailState> {
    return shallowReadonly(this.details);
  }

  get translating(): ReadonlySet<string> {
    return readonly(this.translatingIds);
  }

  initialize(
    chapters: readonly TaskChapter[],
    metadataUnit?: TaskMetadataUnit,
  ): void {
    const unitIndex = new Map<string, number>();
    const offset = metadataUnit ? 1 : 0;
    let finishedChapters = 0;
    const nextChapters = chapters.map<MutableUnitState>((chapter, index) => {
      if (unitIndex.has(chapter.chapterId)) {
        throw new Error(`章节 ID 重复：${chapter.chapterId}`);
      }
      unitIndex.set(chapter.chapterId, index + offset);
      if (chapter.completed) finishedChapters++;
      return {
        kind: chapter.kind,
        chapterId: chapter.chapterId,
        title: chapter.title,
        order: chapter.order,
        status: chapter.completed ? 'done' : 'pending',
      };
    });

    this.details.clear();
    this.unitIndex = unitIndex;
    this.translatingIds.clear();
    this.failed.clear();
    this.finishedChapters = finishedChapters;
    this.chapterList = nextChapters;
    // 仅供 UI 跟踪使用；不限制真实章节 ID，也不把此键传给 Task。
    let metadataKey = '\u0000metadata';
    while (this.unitIndex.has(metadataKey)) metadataKey += '\u0000';
    if (metadataUnit) {
      this.unitIndex.set(metadataKey, 0);
      const metadata: MutableUnitState = {
        kind: 'metadata',
        chapterId: metadataKey,
        title: metadataUnit.title,
        order: -1,
        status: 'pending',
      };
      this.allUnits = [metadata, ...nextChapters];
    } else {
      this.allUnits = nextChapters;
    }
    this.pendingIndex = 0;
    this.isInitialized = true;
  }

  getUnit(chapterId: string): UnitState | undefined {
    const index = this.unitIndex.get(chapterId);
    return index === undefined ? undefined : this.units[index];
  }

  /** 顺序取原文；取消或重试时由 updateStatus 将游标回退。 */
  nextPendingUnit(): UnitState | undefined {
    while (this.pendingIndex < this.allUnits.length) {
      const unit = this.allUnits[this.pendingIndex];
      if (unit.status === 'pending') return readonly(unit);
      this.pendingIndex++;
    }
  }

  get complete(): boolean {
    return (
      this.initialized &&
      this.finishedChapters === this.chapters.length &&
      (!this.metadataUnit || this.metadataUnit.status === 'done')
    );
  }

  /** 正文章节进度；元数据只参与任务完成判断，不计入章节数量。 */
  get progress(): { finished: number; error: number; total: number } {
    return {
      finished: this.finishedChapters,
      error: this.failed.size - Number(this.metadataUnit?.status === 'error'),
      total: this.chapters.length,
    };
  }

  /** 只查看已有预览或报错的单元，保持原目录顺序。 */
  get visibleUnits(): readonly UnitState[] {
    const ids = new Set([...this.details.keys(), ...this.failed]);
    return Array.from(ids, (id) => this.unitIndex.get(id)!)
      .sort((a, b) => a - b)
      .map((index) => this.units[index])
      .filter(
        (unit) =>
          unit.status === 'error' ||
          this.isPausedUnit(unit) ||
          (unit.status === 'translating' &&
            this.details.get(unit.chapterId)?.ready),
      );
  }

  /** 仅用于展示：中止后回到等待，但仍有已完成或失败分段可供预览。 */
  isPausedUnit(unit: UnitState): boolean {
    if (unit.status !== 'pending') return false;
    const detail = this.details.get(unit.chapterId);
    return (
      !!detail?.ready &&
      detail.segments.some(
        (segment) => segment.status === 'done' || segment.status === 'error',
      )
    );
  }

  hasFailedUnits(): boolean {
    return this.failed.size > 0;
  }

  resetFailedUnits(): boolean {
    if (!this.failed.size) return false;
    for (const id of this.failed) {
      this.updateStatus(id, 'pending');
      const state = this.details.get(id);
      if (state) state.errorMessage = undefined;
      this.details.delete(id);
    }
    return true;
  }

  updateStatus(chapterId: string, status: UnitStatus): void {
    const index = this.unitIndex.get(chapterId);
    if (index === undefined) return;
    const ch = this.allUnits[index];
    if (ch.status !== status) {
      if (ch.kind === 'chapter') {
        if (ch.status === 'done') this.finishedChapters--;
        if (status === 'done') this.finishedChapters++;
      }
      if (ch.status === 'translating') this.translatingIds.delete(chapterId);
      if (ch.status === 'error') this.failed.delete(chapterId);
      if (status === 'translating') this.translatingIds.add(chapterId);
      if (status === 'error') this.failed.add(chapterId);
      if (status === 'pending')
        this.pendingIndex = Math.min(index, this.pendingIndex);
      ch.status = status;
    }
    if (status === 'done') {
      const state = this.details.get(chapterId);
      if (state) {
        // 预览可能仍持有状态引用，先释放文本，再移除工作区中的状态。
        state.segments = [];
        state.ready = false;
      }
      this.details.delete(chapterId);
    }
  }

  getUnitDetails(chapterId: string): UnitDetailState | undefined {
    if (!this.unitIndex.has(chapterId)) return undefined;
    let state = this.details.get(chapterId);
    if (!state) {
      state = new UnitDetailState(chapterId);
      this.details.set(chapterId, state);
    }
    return state;
  }
}
