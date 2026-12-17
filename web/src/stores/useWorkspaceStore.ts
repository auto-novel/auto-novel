import type {
  GptWorker,
  WorkspaceTranslatorId,
  SakuraWorker,
  TranslateJob,
  TranslateJobRecord,
} from '@/model/Translator';
import { migrateGptProfile } from '@/model/Translator';
import { createGlobalState } from '@vueuse/core';
import { useLocalStorage } from '@/util';

import { LSKey } from './key';
import { addWorkspaceJob } from './workspaceJob';

interface Workspace<T> {
  workers: T[];
  jobs: TranslateJobRecord[];
}

const createWorkspaceStore = <W extends GptWorker | SakuraWorker>(
  id: string,
  workers: W[],
  migrate?: (ref: Ref<Workspace<W>>) => void,
) => {
  const ref = useLocalStorage<Workspace<W>>(id, {
    workers,
    jobs: [],
  });

  if (migrate) {
    migrate(ref);
  }

  const addWorker = (worker: W) => {
    ref.value.workers.push(worker);
  };
  const updateWorker = (oldId: string, worker: W) => {
    const workers = ref.value.workers;
    const index = workers.findIndex((w) => w.id === oldId);
    if (index < 0 || workers.some((w, i) => i !== index && w.id === worker.id))
      return false;
    workers[index] = worker;
    return true;
  };
  const deleteWorker = (id: string) => {
    ref.value.workers = ref.value.workers.filter((w) => w.id !== id);
  };

  const addJob = (job: TranslateJob, shouldTop = false) => {
    if (!shouldTop) return addWorkspaceJob(ref.value.jobs, job);
    // 重新排队并置顶时，只向同步监听器发布最终顺序。
    const jobs = [...ref.value.jobs];
    if (!addWorkspaceJob(jobs, job, true)) return false;
    ref.value.jobs = jobs;
    return true;
  };
  const deleteJobs = (matches: (job: TranslateJobRecord) => boolean) => {
    const jobs = ref.value.jobs;
    const remaining = jobs.filter((job) => !matches(job));
    if (remaining.length !== jobs.length) ref.value.jobs = remaining;
  };
  const moveJob = (task: string, position: 'top' | 'bottom') => {
    const jobs = [...ref.value.jobs];
    const index = jobs.findIndex((job) => job.task === task);
    if (index < 0) return;
    const [job] = jobs.splice(index, 1);
    if (position === 'top') jobs.unshift(job);
    else jobs.push(job);
    ref.value.jobs = jobs;
  };

  return {
    ref,
    addWorker,
    updateWorker,
    deleteWorker,
    addJob,
    deleteJob: (task: string) => deleteJobs((job) => job.task === task),
    deleteJobs,
    moveJob,
  };
};

/** 2026-12-17：将旧版 Pipeline 翻译器配置合并到 GPT 任务队列所在的工作区。 */
function migrateGptWorkspace(storage: Storage) {
  const workspace = JSON.parse(storage.getItem(LSKey.WorkspaceGpt) ?? '{}');
  if (workspace.version >= 1) return;

  const raw = storage.getItem(LSKey.WorkspaceGptPipeline);
  const workers: GptWorker[] = raw === null ? [] : JSON.parse(raw).workers;
  if (!Array.isArray(workers)) throw new Error('GPT 翻译器配置格式错误');
  workers.forEach(migrateGptProfile);

  // 同步写入版本和配置，写入失败时保留原数据，供下次重试。
  storage.setItem(
    LSKey.WorkspaceGpt,
    JSON.stringify({
      jobs: [],
      ...workspace,
      workers,
      version: 1,
    }),
  );
  if (raw !== null) storage.removeItem(LSKey.WorkspaceGptPipeline);
}

const createGptWorkspaceStore = () => {
  try {
    migrateGptWorkspace(window.localStorage);
  } catch {
    // 旧配置迁移失败时，继续加载现有 GPT 工作区。
  }
  return createWorkspaceStore<GptWorker>(LSKey.WorkspaceGpt, []);
};

const createSakuraWorkspaceStore = () =>
  createWorkspaceStore<SakuraWorker>(
    LSKey.WorkspaceSakura,
    [
      { id: '共享', endpoint: 'https://sakura-share.one' },
      { id: '本机', endpoint: 'http://127.0.0.1:8080' },
      { id: 'AutoDL', endpoint: 'http://127.0.0.1:6006' },
    ],
    (workspace) => {
      // 2025-2-21
      if (
        workspace.value.workers.find(
          (it) => it.endpoint === 'https://sakura-share.one',
        ) === undefined
      ) {
        workspace.value.workers.unshift({
          id: '共享',
          endpoint: 'https://sakura-share.one',
        });
      }
    },
  );

// 保存与跨标签页同步需要在页面卸载后继续运行。
export const useGptWorkspaceStore = createGlobalState(createGptWorkspaceStore);
export const useSakuraWorkspaceStore = createGlobalState(
  createSakuraWorkspaceStore,
);

export function useWorkspaceStore(type: WorkspaceTranslatorId) {
  return type === 'gpt' ? useGptWorkspaceStore() : useSakuraWorkspaceStore();
}
