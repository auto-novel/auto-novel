import type { TranslateJob, TranslateJobRecord } from '@/model/Translator';

export const addWorkspaceJob = (
  jobs: TranslateJobRecord[],
  job: TranslateJob,
  shouldTop = false,
) => {
  const index = jobs.findIndex((it) => it.task === job.task);
  if (index >= 0 && jobs[index].finishAt === undefined) return false;

  const { task, description, createAt } = job;
  const fresh = { task, description, createAt };
  if (shouldTop) {
    if (index >= 0) jobs.splice(index, 1);
    jobs.unshift(fresh);
  } else if (index >= 0) jobs[index] = fresh;
  else jobs.push(fresh);
  return true;
};

/** 一次排队可能拆成多个任务，需要按实际结果提示，不能只看第一个。 */
export const summarizeQueueResults = (results: boolean[]) => {
  if (results.length === 0) {
    return { type: 'error', text: '排队失败：没有选中章节' } as const;
  }
  const success = results.filter(Boolean).length;
  const failed = results.length - success;
  if (failed === 0) {
    return { type: 'success', text: '排队成功' } as const;
  } else if (success === 0) {
    return { type: 'error', text: '排队失败：翻译任务已经存在' } as const;
  } else {
    return {
      type: 'warning',
      text: `${success}个任务已排队，${failed}个任务已经存在`,
    } as const;
  }
};
