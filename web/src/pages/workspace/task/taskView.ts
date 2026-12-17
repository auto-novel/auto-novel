import type { TaskState } from '@/domain/translator';
import type { TranslateJobRecord } from '@/model/Translator';

export interface TaskViewState {
  readonly state?: TaskState;
  readonly initializationError?: string;
}

function getTaskProgress(job: TranslateJobRecord, state?: TaskState) {
  // 历史任务的预览元数据不能用其初始 pending 覆盖已保存的结果。
  const progress = job.progress;
  if (!state?.chapters.length || (job.finishAt && progress)) {
    const total = Math.max(0, progress?.total ?? 0);
    const done = Math.min(total, Math.max(0, progress?.finished ?? 0));
    const error = Math.min(total - done, Math.max(0, progress?.error ?? 0));
    return {
      total,
      done,
      error,
      translating: 0,
      pending: total - done - error,
    };
  }

  const { finished: done, error, total } = state.progress;
  let translating = 0;
  for (const id of state.translating) {
    if (
      id !== state.metadataUnit?.chapterId &&
      state.unitDetails.get(id)?.ready
    )
      translating++;
  }
  return {
    total,
    done,
    error,
    translating,
    pending: total - done - error - translating,
  };
}

export function getTaskView(
  job: TranslateJobRecord,
  { state, initializationError }: TaskViewState = {},
) {
  const progress = getTaskProgress(job, state);
  function getStatus(): 'done' | 'executing' | 'pending' | 'error' {
    if (initializationError) return 'error';
    if (job.finishAt) return 'done';
    if (
      progress.translating > 0 ||
      state?.metadataUnit?.status === 'translating'
    )
      return 'executing';
    if (
      progress.pending === 0 &&
      (progress.error > 0 || state?.metadataUnit?.status === 'error')
    )
      return 'error';
    return 'pending';
  }
  return { progress, status: getStatus() };
}
