import {
  createSingleTaskTranslator,
  getSakuraSegmentLength,
  type SingleTaskTranslatorConfig,
} from './translate-lines';

export type { SingleTaskTranslatorConfig } from './translate-lines';

import type {
  TranslateTaskDesc,
  TranslateTaskOptions,
} from './tasks/task-descriptor';
import { awaitWithSignal, WorkPreparer } from './prepare-work';
import { IndexedDbSegmentCache } from './segment-cache';
import { TaskState } from './task-state';
import { createTranslationTask } from './tasks/create-task';
import type { ChapterSaveResult } from './tasks/task';

interface TaskCallbacks {
  onProgressUpdated: (progress: {
    finished: number;
    error: number;
    total: number;
  }) => void;
  onChapterSaved: (counts: ChapterSaveResult) => void;
  log: (message: string, detail?: readonly string[]) => void;
}

/** 独立入口一次执行一个任务，逐单元结算，不引入工作区调度与持久状态。 */
export async function runTranslationTask(
  desc: TranslateTaskDesc,
  params: TranslateTaskOptions,
  config: SingleTaskTranslatorConfig,
  callbacks: TaskCallbacks,
  signal = new AbortController().signal,
): Promise<'complete' | 'uncomplete' | 'abort'> {
  try {
    signal.throwIfAborted();
    const hasNonstandardSegmentLength =
      config.id === 'sakura' && getSakuraSegmentLength(config) !== 500;
    const translator = await createSingleTaskTranslator(
      config,
      callbacks.log,
      config.id === 'sakura'
        ? new IndexedDbSegmentCache('sakura-seg-cache')
        : undefined,
    );
    signal.throwIfAborted();
    if (desc.type !== 'local') {
      if (!translator.trusted || hasNonstandardSegmentLength) {
        callbacks.log(
          hasNonstandardSegmentLength
            ? '分段长度不是500'
            : (translator.untrustedReason ?? '翻译器不可信，无法上传译文'),
        );
        return 'uncomplete';
      }
    }

    const task = createTranslationTask(desc, config.id, params);
    callbacks.log('获取翻译任务');
    await task.initialize({ signal, onLog: callbacks.log });
    signal.throwIfAborted();
    const state = new TaskState();
    state.initialize(task.chapters, task.metadataUnit);
    callbacks.onProgressUpdated(state.progress);
    const preparer = new WorkPreparer(task);

    for (const unit of state.units) {
      signal.throwIfAborted();
      if (unit.status !== 'pending') continue;
      const work = await preparer.prepareUnit(
        unit,
        {
          onUnitStatus: (chapterId, status) => {
            state.updateStatus(chapterId, status);
            callbacks.onProgressUpdated(state.progress);
          },
          onLog: callbacks.log,
          onChapterSaved: callbacks.onChapterSaved,
        },
        signal,
      );
      if (work) {
        try {
          const lines = await awaitWithSignal(
            translator.translate(work.input, {
              signal,
              onProgress: work.input.onProgress ?? (() => {}),
              onUpdate: work.input.onUpdate,
            }),
            signal,
          );
          signal.throwIfAborted();
          await work.complete(lines);
        } catch (error) {
          if (
            signal.aborted ||
            (error instanceof Error && error.name === 'AbortError')
          ) {
            work.abort();
            throw error;
          }
          work.fail(error);
        }
      }
    }
    signal.throwIfAborted();
    return state.units.every((unit) => unit.status === 'done')
      ? 'complete'
      : 'uncomplete';
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      callbacks.log('中止翻译任务');
      return 'abort';
    }
    callbacks.log(`发生错误，结束翻译任务：${error}`);
    return 'uncomplete';
  }
}
