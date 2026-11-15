import type { Logger, TranslationExecution, TranslationText } from '@/types';
import { ExecutionPool } from '@/execution-pool';
import { translateChapter, type HarnessBatch } from './harness-chapter';
import type { HarnessPreset } from './harness-presets';
import { isAbortError } from '@/utils';

export interface ChapterOptions {
  preset: HarnessPreset;
  key: string;
  requestConcurrency?: number;
  log?: Logger;
}

/** 一章只登记一个工作单元，串行批次和降级请求共用该槽位。 */
export class ChapterExecutor extends ExecutionPool {
  constructor(private readonly config: ChapterOptions) {
    super(config.requestConcurrency);
  }

  estimate(): number {
    return 1;
  }

  translate(text: TranslationText, execution: TranslationExecution) {
    return this.run(execution, ({ signal }, update) => {
      const work = this.track(signal);
      return this.request(
        () =>
          this.translateBatches(text, {
            ...execution,
            signal,
            onUpdate: update,
          }),
        signal,
        work,
      ).finally(work.finish);
    });
  }

  private async translateBatches(
    text: TranslationText,
    execution: TranslationExecution,
  ): Promise<readonly string[]> {
    const { signal } = execution;
    let currentBatch: HarnessBatch | undefined;
    let active = true;
    const tracking = () => active && !signal.aborted;
    const observe = (callback: () => void) => {
      if (!tracking()) return;
      try {
        callback();
      } catch {
        /* 观察者异常不改变翻译或重试。 */
      }
    };
    try {
      signal.throwIfAborted();
      observe(() => execution.onProgress(0));
      signal.throwIfAborted();
      const lines = await translateChapter({
        source: [...text.lines],
        glossary: text.glossary ?? {},
        preset: this.config.preset,
        apiKey: this.config.key,
        signal,
        onLog: (...args) => observe(() => this.config.log?.(...args)),
        onBatchStart: (batch) => {
          if (tracking()) currentBatch = batch;
        },
        onBatchComplete: (batch, translatedLines) => {
          if (!tracking()) return;
          currentBatch = undefined;
          observe(() =>
            execution.onUpdate?.({
              start: batch.start,
              end: batch.end,
              status: 'completed',
              lines: [...translatedLines],
            }),
          );
          if (batch.end < text.lines.length)
            observe(() =>
              execution.onProgress((batch.end / text.lines.length) * 100),
            );
        },
      });
      signal.throwIfAborted();
      observe(() => execution.onProgress(100));
      signal.throwIfAborted();
      return lines;
    } catch (error) {
      if (!isAbortError(error) && currentBatch) {
        const batch = currentBatch;
        observe(() =>
          execution.onUpdate?.({
            start: batch.start,
            end: batch.end,
            status: 'failed',
            error,
          }),
        );
      }
      throw error;
    } finally {
      active = false;
    }
  }
}
