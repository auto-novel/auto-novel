import {
  computed,
  onUnmounted,
  reactive,
  ref,
  shallowReactive,
  watch,
} from 'vue';
import { Toast } from '@novelia/web-kit';
import { createTranslator, TranslationScheduler } from '@auto-novel/translator';

import { useWorkspaceStore } from '@/stores';
import {
  WorkPreparer,
  TaskLifecycle,
  IndexedDbSegmentCache,
  createTranslationTask,
  TaskState,
  TranslateTaskDescriptor,
  awaitWithSignal,
} from '@/domain/translator';
import type { TranslationTask, UnitStatus } from '@/domain/translator';
import { toTranslatorConfig } from '@/model/Translator';
import type {
  TranslateJob,
  TranslateJobRecord,
  WorkspaceTranslatorId,
} from '@/model/Translator';

import type { TaskViewState } from './task/taskView';
import { useWorkspaceLog } from './useWorkspaceLog';

/** 初始化超时；大于接口客户端的 60s 超时，让普通请求先报出自己的原因。 */
const INITIALIZATION_TIMEOUT_MS = 120_000;
// 调度器结算翻译后不再计入保存；web 单独限制慢保存占用的原文/译文快照。
const MAX_UNSETTLED_UNITS = 128;

const describeError = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).trim() || '未知错误';

/** 每个工作区页面持有独立的执行状态，并在页面卸载时停止执行。 */
export function useWorkspaceRuntime(translatorId: WorkspaceTranslatorId) {
  const isSakura = translatorId === 'sakura';
  const segCacheName: ConstructorParameters<typeof IndexedDbSegmentCache>[0] =
    isSakura ? 'sakura-seg-cache' : 'gpt-seg-cache';

  const workspace = useWorkspaceStore(translatorId);
  const jobs = computed(() => workspace.ref.value.jobs);
  const workers = computed(() => workspace.ref.value.workers);
  const { logs, appendLog, clearLogs } = useWorkspaceLog();
  const logTask = (task: string, message: string, warn = false) =>
    appendLog(
      jobs.value.find((job) => job.task === task)?.description || task,
      message,
      warn ? 'warn' : 'info',
    );

  const segmentCache = new IndexedDbSegmentCache(segCacheName);
  const clearTranslationCache = (): Promise<void> => segmentCache.clear();

  /** 调度变化后重新检查上游输入需求。 */
  const scheduler = new TranslationScheduler({
    onDemandChange: () => runProcessLoop(),
  });

  // ========== 任务状态管理 ==========

  interface TaskRuntime {
    lifecycle: TaskLifecycle;
    task?: TranslationTask;
    state?: TaskState;
    initializing?: AbortController;
    initializationError?: string;
  }

  /** 每个任务版本只有一个运行时；浅响应式保留任务和控制器的原始身份。 */
  const taskRuntimes = shallowReactive(new Map<string, TaskRuntime>());
  const taskViews = computed<ReadonlyMap<string, TaskViewState>>(() => {
    const views = new Map<string, TaskViewState>();
    for (const [key, { state, initializationError }] of taskRuntimes) {
      if (state || initializationError !== undefined)
        views.set(key, { state, initializationError });
    }
    return views;
  });

  interface WorkerState {
    running: boolean;
    trusted?: boolean;
  }
  const workerStates = ref(new Map<string, WorkerState>());
  const unregisterWorkers = new Map<
    string,
    (options?: { abort?: boolean }) => void
  >();
  let trustedInputsController = new AbortController();

  // 当前原文需求之外，只提前准备一个任务目录；同时最多获取一份原文。
  const taskPrefetchWindow = 2;
  let wakeProcessLoop: (() => void) | undefined;
  let processLoopAbortController: AbortController | null = null;
  let disposed = false;

  onUnmounted(() => {
    disposed = true;
    for (const key of taskRuntimes.keys()) clearTaskRuntimeState(key);
    processLoopAbortController?.abort();
    scheduler.dispose();
    unregisterWorkers.clear();
    workerStates.value.clear();
  });

  function getOrCreateTask(
    taskDesc: string,
    runtime: TaskRuntime,
  ): TranslationTask {
    if (!runtime.task) {
      const { desc, params } = TranslateTaskDescriptor.parse(taskDesc);
      runtime.task = createTranslationTask(desc, translatorId, params);
    }
    return runtime.task;
  }

  /** 同轮内容量只区分是否要求可信翻译器，每类只尝试队列中最早的待处理单元。 */
  function* schedulableUnits() {
    let firstTrustedOnly: boolean | undefined;
    for (const job of jobs.value) {
      if (job.finishAt) continue;
      const runtime = taskRuntimes.get(job.task);
      if (!runtime) continue;
      const { task, state } = runtime;
      if (!task?.initialized || !state) continue;
      const trustedOnly = task.type !== 'local';
      if (trustedOnly === firstTrustedOnly || !canRunTask(task)) continue;
      const unit = state.nextPendingUnit();
      if (!unit) continue;
      yield { job, unit, state, task, runtime, trustedOnly };
      if (firstTrustedOnly !== undefined) return;
      firstTrustedOnly = trustedOnly;
    }
  }

  function hasRunningWorker(): boolean {
    return [...workerStates.value.values()].some(
      (s) => s.running && s.trusted !== undefined,
    );
  }

  function canRunTask(task: TranslationTask): boolean {
    return task.type === 'local'
      ? hasRunningWorker()
      : [...workerStates.value.values()].some(
          (state) => state.running && state.trusted === true,
        );
  }

  function abortInitializations(remoteOnly = false): void {
    for (const runtime of taskRuntimes.values()) {
      if (!runtime.initializing) continue;
      if (remoteOnly && runtime.task?.type === 'local') continue;
      runtime.initializing.abort();
      runtime.initializing = undefined;
      // 不复用可能仍在等待插件返回的旧初始化快照。
      runtime.task = undefined;
    }
  }

  /** 串行加载目录，已交给流水线的任务不占上游目录窗口。 */
  function initializeNextTask(): void {
    if ([...taskRuntimes.values()].some((runtime) => runtime.initializing))
      return;
    // 窗口跟随当前顺序；低优先级的已有快照不能挡住新队首。
    let activeTasks = 0;
    for (const job of jobs.value) {
      const runtime = taskRuntimes.get(job.task);
      if (!runtime || job.finishAt || runtime.initializationError !== undefined)
        continue;
      let task: TranslationTask;
      try {
        task = getOrCreateTask(job.task, runtime);
      } catch (error) {
        reportInitializationError(job, runtime, error);
        continue;
      }
      if (!canRunTask(task)) continue;
      const state = runtime.state;
      if (state?.initialized) {
        if (
          (state.nextPendingUnit() ||
            [...state.translating].some(
              (id) => !state.unitDetails.get(id)?.ready,
            )) &&
          ++activeTasks >= taskPrefetchWindow
        )
          return;
        continue;
      }
      const controller = new AbortController();
      runtime.initializing = controller;
      void initializeTask(job, runtime, controller);
      return;
    }
  }

  function clearTaskRuntimeState(task: string): void {
    const runtime = taskRuntimes.get(task);
    runtime?.lifecycle.abort();
    runtime?.initializing?.abort();
    taskRuntimes.delete(task);
  }

  // ========== 全局处理循环 ==========

  /**
   * 其他标签页修改工作区时，localStorage 同步会整体替换 jobs 里的对象，
   * 执行中持有的 job 引用随之失效。写回状态前必须重新取当前对象。
   */
  function findCurrentJob(job: TranslateJob): TranslateJobRecord | undefined {
    return jobs.value.find(
      (it) => it.task === job.task && it.createAt === job.createAt,
    );
  }

  function updateJobCompletion(
    job: TranslateJob,
    runtime: TaskRuntime,
    state: TaskState,
  ): void {
    const currentJob = findCurrentJob(job);
    if (
      disposed ||
      !currentJob ||
      taskRuntimes.get(job.task) !== runtime ||
      runtime.state !== state
    ) {
      return;
    }
    if (state.complete) {
      currentJob.finishAt = Date.now();
    }
    runProcessLoop();
  }

  function runProcessLoop(): void {
    if (disposed || !hasRunningWorker()) return;
    initializeNextTask();
    if (processLoopAbortController) {
      wakeProcessLoop?.();
      return;
    }
    if (schedulableUnits().next().done) return;
    const controller = new AbortController();
    processLoopAbortController = controller;
    const signal = controller.signal;
    const abortTrusted = () => trustedInputsController.abort();
    signal.addEventListener('abort', abortTrusted, { once: true });
    const settlements = new Set<Promise<void>>();
    let wake: (() => void) | undefined;
    wakeProcessLoop = () => wake?.();

    void (async () => {
      try {
        while (!signal.aborted && hasRunningWorker()) {
          initializeNextTask();
          // 原文准备也消耗预算；先预留再下载，不再额外预取未知数量的章节。
          let selected;
          for (const item of schedulableUnits()) {
            if (settlements.size >= MAX_UNSETTLED_UNITS) break;
            if (item.trustedOnly && trustedInputsController.signal.aborted)
              trustedInputsController = new AbortController();
            const inputSignal = item.runtime.lifecycle.signalFor(
              item.trustedOnly ? trustedInputsController.signal : signal,
            );
            const reservation = scheduler.reserveInput({
              trustedOnly: item.trustedOnly,
              signal: inputSignal,
            });
            if (reservation) {
              selected = { ...item, reservation, inputSignal };
              break;
            }
          }
          if (!selected) {
            if (settlements.size === 0 && schedulableUnits().next().done) break;
            await new Promise<void>((resolve) => {
              const resume = () => {
                signal.removeEventListener('abort', resume);
                resolve();
              };
              wake = resume;
              signal.addEventListener('abort', resume, { once: true });
              if (signal.aborted) resume();
            });
            wake = undefined;
            continue;
          }
          const { job, unit, state, task, runtime, reservation, inputSignal } =
            selected;
          const isCurrentTask = () =>
            !disposed &&
            taskRuntimes.get(job.task) === runtime &&
            !!findCurrentJob(job);
          state.updateStatus(unit.chapterId, 'translating');
          try {
            const work = await new WorkPreparer(task).prepareUnit(
              unit,
              {
                onUnitStatus: (chapterId: string, status: UnitStatus) => {
                  if (!isCurrentTask()) return;
                  state.updateStatus(chapterId, status);
                  findCurrentJob(job)!.progress = state.progress;
                },
                onLog: (message: string) => {
                  if (isCurrentTask()) logTask(job.task, message);
                },
                segmentTracker: state.getUnitDetails(unit.chapterId),
              },
              // reservation 的取消转发在翻译结算后结束；保存必须继续跟随任务/轮次。
              inputSignal,
              reservation.signal,
            );
            if (!work) {
              if (isCurrentTask()) updateJobCompletion(job, runtime, state);
              continue;
            }
            // submit 的 Promise 是整篇翻译结果；保存也纳入 web 自己的结算集合。
            const settlement = (async () => {
              try {
                const lines = await reservation.submit({
                  ...work.input,
                  getPriority: () => {
                    const index = jobs.value.findIndex(
                      (it) => it.task === job.task,
                    );
                    return index < 0 ? Infinity : index;
                  },
                });
                await work.complete(lines);
              } catch (error) {
                work.fail(error);
              } finally {
                if (isCurrentTask()) updateJobCompletion(job, runtime, state);
              }
            })();
            settlements.add(settlement);
            const settled = () => {
              settlements.delete(settlement);
              wake?.();
            };
            void settlement.then(settled, (error: unknown) => {
              appendLog(
                '工作区',
                `章节结算失败：${describeError(error)}`,
                'warn',
              );
              settled();
            });
          } finally {
            // 已提交时无副作用；准备失败/空单元/无原文时释放名额。
            reservation.release();
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          appendLog('工作区', `翻译调度失败：${describeError(error)}`, 'warn');
          console.warn('翻译调度失败', error);
        }
      } finally {
        controller.abort();
        signal.removeEventListener('abort', abortTrusted);
        await Promise.allSettled(settlements);
      }
    })().finally(() => {
      if (processLoopAbortController !== controller) return;
      processLoopAbortController = null;
      wakeProcessLoop = undefined;
      runProcessLoop();
    });
  }

  // ========== Worker 生命周期管理 ==========

  const startWorker = async (workerId: string) => {
    if (workerStates.value.get(workerId)?.running) return;

    const w = workers.value.find((w) => w.id === workerId);
    if (!w) {
      Toast.error(`翻译器 ${workerId} 不存在`);
      return;
    }

    const state = reactive<WorkerState>({
      running: true,
    });
    workerStates.value.set(workerId, state);
    for (const runtime of taskRuntimes.values()) {
      runtime.initializationError = undefined;
    }

    try {
      const secrets = 'key' in w ? [w.key] : [];
      const log = (msg: string) => appendLog(w.id, msg, 'info', secrets);
      log('正在启动翻译器');
      const config = toTranslatorConfig(translatorId, w);
      if (
        config.kind === 'sakura' ||
        (config.kind === 'openai' && config.strategy !== 'chapter')
      ) {
        config.cache = segmentCache;
      }
      const t = await createTranslator({ ...config, log });

      if (workerStates.value.get(workerId) !== state) return;

      state.trusted = t.trusted === true;
      if (!t.trusted)
        log(`翻译器仅可用于本地翻译：${t.untrustedReason ?? '未通过可信检查'}`);

      unregisterWorkers.set(workerId, scheduler.register(t));
      log('翻译器已启动');

      runProcessLoop();
    } catch (e) {
      if (workerStates.value.get(workerId) !== state) return;
      stopWorker(workerId, '启动失败');
      appendLog(
        w.id,
        `翻译器启动失败：${e}`,
        'warn',
        'key' in w ? [w.key] : [],
      );
      Toast.error(`翻译器启动失败：${e}`);
    }
  };

  const stopWorker = (workerId: string, reason = '手动停止') => {
    const state = workerStates.value.get(workerId);
    if (!state?.running) return;

    unregisterWorkers.get(workerId)?.({ abort: true });
    unregisterWorkers.delete(workerId);
    appendLog(workerId, `翻译器已停止（${reason}）`);

    workerStates.value.set(workerId, { ...state, running: false });

    if (
      ![...workerStates.value.values()].some(
        (s) => s.running && s.trusted === true,
      )
    ) {
      trustedInputsController.abort();
      abortInitializations(true);
    }

    if ([...workerStates.value.values()].every((s) => !s.running)) {
      abortInitializations();
      processLoopAbortController?.abort();
      scheduler.dispose();
    }
    runProcessLoop();
  };

  const startAllWorkers = () => {
    for (const w of workers.value) startWorker(w.id);
  };

  const stopAllWorkers = () => {
    for (const id of workerStates.value.keys()) stopWorker(id);
  };

  // 其他标签页可能删除或重命名正在启动、运行中的翻译器。
  watch(
    () => new Set(workers.value.map((worker) => worker.id)),
    (ids) => {
      for (const id of workerStates.value.keys()) {
        if (ids.has(id)) continue;
        stopWorker(id, '配置已移除');
        workerStates.value.delete(id);
      }
    },
    { flush: 'sync' },
  );

  // 原文获取阶段可删除；原文就绪后直到保存结束，仍视为执行中。
  function inExecution(task: string): boolean {
    const state = taskRuntimes.get(task)?.state;
    if (!state) return false;
    for (const id of state.translating) {
      if (state.unitDetails.get(id)?.ready) return true;
    }
    return false;
  }

  const deleteJob = (task: string) => {
    if (inExecution(task)) {
      Toast.error('任务正在翻译或保存中，请先停止翻译器');
      return;
    }
    workspace.deleteJob(task);
  };

  const deleteJobs = (mode: 'completed' | 'all') => {
    let retained = 0;
    workspace.deleteJobs((job) => {
      if (mode === 'completed' && !job.finishAt) return false;
      if (!inExecution(job.task)) return true;
      retained++;
      return false;
    });
    if (retained) Toast.info(`已保留 ${retained} 个正在翻译或保存的任务`);
  };

  /** 不传 task 时重试所有失败任务。 */
  const retryTask = (task?: string) => {
    if (!hasRunningWorker()) {
      Toast.info('请先启动翻译器后再重试');
      return;
    }
    for (const job of jobs.value) {
      if (task !== undefined && job.task !== task) continue;
      const runtime = taskRuntimes.get(job.task);
      if (!runtime) continue;
      const state = runtime.state;
      if (state?.resetFailedUnits()) {
        delete job.finishAt;
        job.progress = state.progress;
      }
      runtime.initializationError = undefined;
    }
    runProcessLoop();
  };

  function reportInitializationError(
    job: TranslateJob,
    runtime: TaskRuntime,
    error: unknown,
  ): void {
    runtime.initializationError = describeError(error);
    // 丢弃可能只初始化了一半的实例，重试时重新创建。
    runtime.task = undefined;
    logTask(job.task, `任务初始化失败：${runtime.initializationError}`, true);
    console.warn('任务初始化失败', job.task, error);
  }

  async function initializeTask(
    job: TranslateJob,
    runtime: TaskRuntime,
    controller: AbortController,
  ): Promise<void> {
    const signal = runtime.lifecycle.signalFor(controller.signal);
    const isCurrentInitialization = () =>
      !disposed &&
      taskRuntimes.get(job.task) === runtime &&
      runtime.initializing === controller;
    // 底层 Promise 可能不响应 abort，超时必须能结束这里的 await。
    const timer = setTimeout(
      () =>
        controller.abort(
          new DOMException(
            `任务初始化超时（${INITIALIZATION_TIMEOUT_MS / 1000} 秒）`,
            'TimeoutError',
          ),
        ),
      INITIALIZATION_TIMEOUT_MS,
    );
    try {
      const task = getOrCreateTask(job.task, runtime);
      signal.throwIfAborted();
      await awaitWithSignal(
        task.initialize({
          signal,
          onLog: (message) => {
            if (!signal.aborted) logTask(job.task, message);
          },
        }),
        signal,
      );
      if (signal.aborted || !isCurrentInitialization()) return;
      const currentJob = findCurrentJob(job);
      if (!currentJob) return;
      const state = reactive(new TaskState()) as TaskState;
      state.initialize(task.chapters, task.metadataUnit);
      runtime.state = state;
      runtime.initializationError = undefined;
      currentJob.progress = state.progress;
      updateJobCompletion(job, runtime, state);
    } catch (e) {
      // 停止、删除、卸载会先清掉 initializing；剩下的失败必须上报。
      if (isCurrentInitialization()) reportInitializationError(job, runtime, e);
    } finally {
      clearTimeout(timer);
      if (isCurrentInitialization()) {
        runtime.initializing = undefined;
        // 启动后按窗口补齐目录和原文；页面挂载时不批量请求。
        runProcessLoop();
      }
    }
  }

  watch(
    () => jobs.value.map((job) => [job.task, job.createAt] as const),
    () => {
      if (disposed) return;
      const workspaceJobs = [...jobs.value];
      const activeTasks = new Set(workspaceJobs.map((job) => job.task));
      for (const task of taskRuntimes.keys()) {
        if (!activeTasks.has(task)) clearTaskRuntimeState(task);
      }

      for (const job of workspaceJobs) {
        const runtime = taskRuntimes.get(job.task);
        if (!runtime || runtime.lifecycle.createAt !== job.createAt) {
          clearTaskRuntimeState(job.task);
          taskRuntimes.set(
            job.task,
            shallowReactive<TaskRuntime>({
              lifecycle: new TaskLifecycle(job.createAt),
            }),
          );
        }
      }
      scheduler.refreshScheduling();
      runProcessLoop();
    },
    // 删除／替换同步终止旧版本，不能等下一次渲染才阻止保存。
    { immediate: true, flush: 'sync' },
  );

  return {
    logs,
    clearLogs,
    jobs,
    clearTranslationCache,
    taskViews,
    workerStates,
    startWorker,
    stopWorker,
    startAllWorkers,
    stopAllWorkers,
    deleteJob,
    deleteJobs,
    retryTask,
    moveJob: workspace.moveJob,
    runProcessLoop,
  };
}
