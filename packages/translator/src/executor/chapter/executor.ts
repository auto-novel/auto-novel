import type { Logger, TranslationExecution, TranslationText } from '@/types';
import { Executor, type ExecutionContext } from '../base';
import {
  translateChapter,
  type ChapterBatch,
  type ChapterOptions,
} from './translate';
import { isAbortError } from '@/utils';

interface ChapterExecutorOptions extends ChapterOptions {
  requestConcurrency?: number;
  log?: Logger;
}

/** 一章只登记一个工作单元，串行批次和降级请求共用该槽位。 */
export class ChapterExecutor extends Executor {
  constructor(private readonly config: ChapterExecutorOptions) {
    super(config.requestConcurrency);
  }

  estimate(): number {
    return 1;
  }

  translate(text: TranslationText, execution: TranslationExecution) {
    return this.run(execution, (context) => {
      const work = this.track(context.signal);
      return this.request(
        () => this.translateBatches(text, context),
        context.signal,
        work,
      ).finally(work.finish);
    });
  }

  private async translateBatches(
    text: TranslationText,
    { signal, onProgress, onUpdate, observe }: ExecutionContext,
  ): Promise<readonly string[]> {
    let currentBatch: ChapterBatch | undefined;
    try {
      onProgress(0);
      signal.throwIfAborted();
      const lines = await translateChapter({
        source: [...text.lines],
        glossary: text.glossary ?? {},
        rules: this.config.rules,
        outputFormat: this.config.outputFormat,
        complete: this.config.complete,
        signal,
        onLog: (...args) => observe(() => this.config.log?.(...args)),
        onBatchStart: (batch) => {
          currentBatch = batch;
        },
        onBatchComplete: (batch, translatedLines) => {
          currentBatch = undefined;
          onUpdate({
            start: batch.start,
            end: batch.end,
            status: 'completed',
            lines: translatedLines,
          });
          if (batch.end < text.lines.length) {
            onProgress((batch.end / text.lines.length) * 100);
          }
        },
      });
      signal.throwIfAborted();
      onProgress(100);
      signal.throwIfAborted();
      return lines;
    } catch (error) {
      if (!isAbortError(error) && currentBatch) {
        onUpdate({
          start: currentBatch.start,
          end: currentBatch.end,
          status: 'failed',
          error,
        });
      }
      throw error;
    }
  }
}
