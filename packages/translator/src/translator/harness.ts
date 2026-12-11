import type {
  Logger,
  TranslationCache,
  TranslationExecution,
  TranslationText,
  Translator,
} from '@/types';
import { translatorLoads, type TranslatorLoad } from '@/scheduling';
import { translateChapter, type HarnessBatch } from './harness-chapter';
import type { HarnessPreset } from './harness-presets';
import { isAbortError } from '@/utils';

export interface HarnessTranslatorConfig {
  preset: HarnessPreset;
  key: string;
  requestConcurrency?: number;
  log?: Logger;
  /** 为统一配置结构保留；Harness 尚不使用缓存。 */
  cache?: TranslationCache;
}

/** 每章占一个工作单元，直接调用和调度器调用共享同一组槽位。 */
export class HarnessTranslator implements Translator, TranslatorLoad {
  readonly trusted = true;
  readonly concurrency: number;
  private active = 0;
  private outstanding = 0;
  private readonly waiting = new Set<() => void>();
  private readonly listeners = new Set<() => void>();
  private notificationQueued = false;

  constructor(private readonly config: HarnessTranslatorConfig) {
    this.concurrency = config.requestConcurrency ?? 1;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1) {
      throw new RangeError('requestConcurrency must be a positive integer');
    }
    translatorLoads.set(this, this);
  }

  get pending(): number {
    return this.outstanding;
  }

  estimate(): number {
    return 1;
  }

  subscribe(listener: () => void): () => void {
    const subscribed = () => listener();
    this.listeners.add(subscribed);
    return () => {
      this.listeners.delete(subscribed);
    };
  }

  private notify(): void {
    if (this.notificationQueued) return;
    this.notificationQueued = true;
    queueMicrotask(() => {
      this.notificationQueued = false;
      // 快照避免回调中新订阅的监听器进入当前轮通知。
      const listeners = [...this.listeners];
      for (const listener of listeners) {
        if (!this.listeners.has(listener)) continue;
        try {
          listener();
        } catch {
          /* 负载观察者不能影响翻译。 */
        }
      }
    });
  }

  private drain(): void {
    for (const start of this.waiting) {
      if (this.active >= this.concurrency) break;
      start();
    }
  }

  translate(
    text: TranslationText,
    execution: TranslationExecution,
  ): Promise<readonly string[]> {
    const { signal } = execution;
    if (signal.aborted) return Promise.reject(signal.reason);
    // 必须先同步登记，再执行任何外部回调。
    this.outstanding++;
    this.notify();
    return new Promise((resolve, reject) => {
      let running = false;
      const finish = () => {
        signal.removeEventListener('abort', abort);
        this.outstanding--;
        this.notify();
      };
      const abort = () => {
        reject(signal.reason);
        if (!running && this.waiting.delete(start)) finish();
      };
      const start = () => {
        this.waiting.delete(start);
        running = true;
        this.active++;
        void this.run(text, execution)
          .then(resolve, reject)
          .finally(() => {
            // 取消不释放仍在底层执行的整章。
            this.active--;
            finish();
            this.drain();
          });
      };
      this.waiting.add(start);
      signal.addEventListener('abort', abort, { once: true });
      this.drain();
    });
  }

  private async run(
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
          if (text.lines.length)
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
