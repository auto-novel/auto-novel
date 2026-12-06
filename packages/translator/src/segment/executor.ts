import type {
  TranslationExecution,
  TranslationText,
  TranslationUpdate,
} from '@/types';
import type { TranslatorLoad } from '@/scheduling';
import type { Segment, SegmentExecutorOptions, SegmentBackend } from './types';
import { attemptTranslation } from './attempt';
import {
  mergeTranslatedLines,
  postprocessTranslationLines,
  splitPassthroughLines,
} from '@/lines';
import { assembleSegments, segmentLines } from './split';
import { TranslationRejected } from '@/errors';

interface SegmentWork {
  inFlight: boolean;
  finish: () => void;
}

/**
 * 整篇文本的分段执行器，负责分段、并发、缓存和重试；底层请求由 SegmentBackend 提供。
 * 每实例共享槽位；取消只停止等待，已经开始的请求直到真正结束才释放槽位。
 */
export class SegmentExecutor implements TranslatorLoad {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  readonly concurrency: number;
  private readonly segmentLength: number;
  private outstanding = 0;
  private readonly listeners = new Set<() => void>();
  private notificationQueued = false;

  constructor(private readonly options: SegmentExecutorOptions = {}) {
    this.concurrency = options.requestConcurrency ?? 1;
    this.segmentLength = options.segmentLength ?? 1500;
    for (const [name, value] of [
      ['requestConcurrency', this.concurrency],
      ['segmentLength', this.segmentLength],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive integer`);
      }
    }
  }

  /** 请求工作的保守等价量，包含缓存读取等待，不含缓存写入；不是已就绪的 HTTP 数。 */
  get pending(): number {
    return this.outstanding;
  }

  estimate(text: TranslationText): number {
    return Math.max(1, segmentLines(text.lines, this.segmentLength, 30).length);
  }

  subscribe(listener: () => void): () => void {
    // 独立包装使同一回调的多次订阅也能分别取消。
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
      // 快照避免观察回调中新订阅的监听器加入当前轮，或反复订阅导致无限遍历。
      const listeners = [...this.listeners];
      for (const listener of listeners) {
        if (!this.listeners.has(listener)) continue;
        try {
          listener();
        } catch {
          // 观察者错误不能影响执行或其他观察者。
        }
      }
    });
  }

  private track(signal: AbortSignal): SegmentWork {
    let finished = false;
    const work: SegmentWork = {
      inFlight: false,
      finish: () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', abort);
        this.outstanding--;
        this.notify();
      },
    };
    const abort = () => {
      if (!work.inFlight) work.finish();
    };
    this.outstanding++;
    signal.addEventListener('abort', abort, { once: true });
    this.notify();
    return work;
  }

  private acquire(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(start);
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      const start = () => {
        if (signal.aborted) return abort();
        if (this.active >= this.concurrency) return;
        this.waiting.delete(start);
        signal.removeEventListener('abort', abort);
        this.active++;
        resolve(() => {
          this.active--;
          for (const wake of this.waiting) {
            if (this.active >= this.concurrency) break;
            wake();
          }
        });
      };
      this.waiting.add(start);
      signal.addEventListener('abort', abort, { once: true });
      start();
    });
  }

  /**
   * 只在后台调用边界持槽；缓存、结构校验和重试间隙不占请求槽。
   * fallback 内部串行请求整体占一槽。
   */
  private async request<T>(
    invoke: () => Promise<T>,
    signal: AbortSignal,
    work: SegmentWork,
    fail: (error: unknown) => void,
    retryable = true,
  ): Promise<T> {
    const release = await this.acquire(signal);
    try {
      signal.throwIfAborted();
      work.inFlight = true;
      return await invoke();
    } catch (error) {
      // 致命失败必须在释放槽位前取消兄弟分段，避免错误传播途中补发请求。
      if (!retryable || !(error instanceof TranslationRejected)) {
        fail(error);
      }
      throw error;
    } finally {
      work.inFlight = false;
      if (signal.aborted) work.finish();
      release();
    }
  }

  async translate(
    backend: SegmentBackend,
    text: TranslationText,
    execution: TranslationExecution,
  ): Promise<readonly string[]> {
    execution.signal.throwIfAborted();
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort(execution.signal.reason);
    execution.signal.addEventListener('abort', abort, { once: true });
    let stopWaiting!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stopWaiting = () => reject(signal.reason);
      signal.addEventListener('abort', stopWaiting, { once: true });
    });
    void cancelled.catch(() => {});
    const update = (event: TranslationUpdate) => {
      if (signal.aborted) return;
      try {
        execution.onUpdate?.(event);
      } catch {
        // 增量预览只是观察，不影响请求、缓存和最终结算。
      }
    };
    try {
      const ranges = segmentLines(text.lines, this.segmentLength, 30);
      const segments = assembleSegments(
        text.lines,
        ranges,
        text.glossary ?? {},
        text.history,
      );
      // 在任何 await 或用户回调前一次性登记整章，避免调度器低估大章负载。
      const work = segments.map(() => this.track(signal));
      let completed = 0;
      execution.onProgress(text.lines.length === 0 ? 100 : 0);
      signal.throwIfAborted();
      const tasks = segments.map(async (segment, index) => {
        const range = ranges[index];
        const fail = (error: unknown) => {
          if (signal.aborted) return;
          // 在取消兄弟分段和结算整章之前报告根因，不把连带取消误报为分段失败。
          update({ ...range, status: 'failed', error });
          controller.abort(error);
        };
        try {
          signal.throwIfAborted();
          const limitedBackend: SegmentBackend = {
            ...backend,
            translate: (request) =>
              this.request(
                () => backend.translate(request),
                signal,
                work[index],
                fail,
              ),
            fallback: backend.fallback
              ? (request) =>
                  this.request(
                    () => backend.fallback!(request),
                    signal,
                    work[index],
                    fail,
                    false,
                  )
              : undefined,
          };
          const translated = await this.translateSegment(
            limitedBackend,
            segment,
            signal,
            (lines) => {
              work[index].finish();
              if (execution.onUpdate) {
                update({ ...range, status: 'completed', lines: [...lines] });
              }
              // 回调可同步停止任务，此时不应再写缓存或上报进度。
              signal.throwIfAborted();
            },
          );
          signal.throwIfAborted();
          completed += segment.lines.length;
          execution.onProgress((completed / text.lines.length) * 100);
          return translated;
        } catch (error) {
          fail(error);
          throw error;
        } finally {
          work[index].finish();
        }
      });
      return await Promise.race([
        Promise.all(tasks).then((results) => results.flat()),
        cancelled,
      ]);
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      execution.signal.removeEventListener('abort', abort);
      signal.removeEventListener('abort', stopWaiting);
    }
  }

  private async translateSegment(
    backend: SegmentBackend,
    segment: Segment,
    signal: AbortSignal,
    onTranslated: (lines: string[]) => void,
  ): Promise<string[]> {
    const complete = (lines: string[]) => {
      onTranslated(lines);
      return lines;
    };
    const reuse = (lines: readonly string[]) => {
      try {
        return postprocessTranslationLines(segment.lines, lines);
      } catch {
        return undefined;
      }
    };
    if (segment.reusableLines) {
      const reused = reuse(segment.reusableLines);
      if (reused) return complete(reused);
    }
    const { indexes, content } = splitPassthroughLines(segment.lines);
    if (content.length === 0) return complete([...segment.lines]);
    let cacheKey: string | undefined;
    let cached: readonly string[] | undefined;
    const cache = this.options.cache;
    if (cache) {
      try {
        cacheKey = backend.getCacheKey?.(segment);
        if (cacheKey !== undefined) cached = await cache.get(cacheKey);
      } catch (error) {
        signal.throwIfAborted();
        backend.log?.(`读取翻译缓存失败，已跳过：${String(error)}`);
      }
    }
    signal.throwIfAborted();
    if (cached) {
      const reused = reuse(cached);
      if (reused) return complete(reused);
    }
    const translated = mergeTranslatedLines(
      segment.lines,
      indexes,
      await attemptTranslation(backend, {
        lines: content,
        context: segment.context,
        signal,
      }),
    );
    signal.throwIfAborted();
    // 已经没有待发请求，慢缓存写入不应让供料侧误判请求队列仍然充足。
    onTranslated(translated);
    if (cache && cacheKey !== undefined) {
      try {
        await cache.set(cacheKey, translated);
      } catch (error) {
        signal.throwIfAborted();
        backend.log?.(`写入翻译缓存失败，已跳过：${String(error)}`);
      }
    }
    signal.throwIfAborted();
    return translated;
  }
}
