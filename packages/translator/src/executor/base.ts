import type { TranslationExecution, TranslationText } from '@/types';

export interface ExecutionContext extends Required<TranslationExecution> {
  abort(reason: unknown): void;
  observe(callback: () => void): void;
}

/** 内置翻译器的请求负载；translate 必须在首次 await/外部回调前同步登记工作量。 */
export interface TranslatorLoad {
  /** 执行器强制执行的请求并发上限。 */
  readonly concurrency: number;
  /** 已接收但尚未完成的请求等价工作量，包含在途请求。 */
  readonly pending: number;
  /** 同步、无副作用的正整数估算。 */
  estimate(text: TranslationText): number;
  subscribe(listener: () => void): () => void;
}

interface Work {
  inFlight: boolean;
  finish: () => void;
}

/** 每实例一组槽位。取消立即结束等待，但在途工作直到实际结束才释放槽位和负载。 */
export abstract class Executor implements TranslatorLoad {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  readonly concurrency: number;
  private outstanding = 0;
  private readonly listeners = new Set<() => void>();
  private notificationQueued = false;

  constructor(requestConcurrency = 1) {
    if (!Number.isSafeInteger(requestConcurrency) || requestConcurrency < 1) {
      throw new RangeError('requestConcurrency must be a positive integer');
    }
    this.concurrency = requestConcurrency;
  }

  abstract translate(
    text: TranslationText,
    execution: TranslationExecution,
  ): Promise<readonly string[]>;
  abstract estimate(text: TranslationText): number;

  /** 请求工作的保守等价量，包含缓存读取等待，不含缓存写入；不是已就绪的 HTTP 数。 */
  get pending(): number {
    return this.outstanding;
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

  protected track(signal: AbortSignal): Work {
    let finished = false;
    const work: Work = {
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

  protected async request<T>(
    invoke: () => Promise<T>,
    signal: AbortSignal,
    work: Work,
    onError?: (error: unknown) => void,
  ): Promise<T> {
    const release = await this.acquire(signal);
    try {
      signal.throwIfAborted();
      work.inFlight = true;
      return await invoke();
    } catch (error) {
      // 在释放槽位前通知策略，允许它先取消同一任务的其他工作。
      onError?.(error);
      throw error;
    } finally {
      work.inFlight = false;
      if (signal.aborted) work.finish();
      release();
    }
  }

  /** 同步调用 execute 登记工作量，取消只中断调用方等待。 */
  protected async run<T>(
    execution: TranslationExecution,
    execute: (context: ExecutionContext) => Promise<T>,
  ): Promise<T> {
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
    let active = true;
    const observe = (callback: () => void) => {
      if (!active || signal.aborted) return;
      try {
        callback();
      } catch {
        // 观察者异常不影响请求、缓存和最终结算。
      }
    };
    const context: ExecutionContext = {
      signal,
      abort: (reason) => controller.abort(reason),
      observe,
      onProgress: (percent) => observe(() => execution.onProgress(percent)),
      onUpdate: (event) =>
        observe(() => {
          execution.onUpdate?.(
            event.status === 'completed'
              ? { ...event, lines: [...event.lines] }
              : event,
          );
        }),
    };
    try {
      return await Promise.race([execute(context), cancelled]);
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      active = false;
      execution.signal.removeEventListener('abort', abort);
      signal.removeEventListener('abort', stopWaiting);
    }
  }
}
