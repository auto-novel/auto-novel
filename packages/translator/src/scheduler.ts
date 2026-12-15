import type {
  TranslationTask,
  TranslationText,
  TranslationUpdate,
  Translator,
} from '@/types';
import { translatorLoads, type TranslatorLoad } from '@/executor';
import { isAbortError } from '@/utils';

interface Registration {
  translator: Translator;
  load?: TranslatorLoad;
  active: Set<Task>;
  unsubscribe(): void;
}

interface Reservation {
  trustedOnly: boolean;
  release(): void;
}

export interface InputReservation {
  /** 准备原文时使用；释放、外部取消或 dispose 都会中止它。 */
  readonly signal: AbortSignal;
  /** 消耗名额并投递；不可升级为未预留的可信限制，返回值不包含调用侧保存。 */
  submit(input: TranslationTask): Promise<string[]>;
  /** 幂等；准备失败、没有下一章时必须释放，提交后调用无副作用。 */
  release(): void;
}

interface InputReservationOptions {
  trustedOnly?: boolean;
  signal?: AbortSignal;
}

interface Task {
  input: TranslationTask;
  controller: AbortController;
  settled: boolean;
  progress: number;
  cleanup(): void;
  resolve(lines: string[]): void;
  reject(error: unknown): void;
}

export interface SchedulerOptions {
  /** 需求可能变化时的提示，微任务合并；收到后可尝试 reserveInput。 */
  onDemandChange?: () => void;
}

// 除请求工作量预算外，限制尚未结算的整篇数量，避免慢缓存写入无限积压。
const MAX_BUFFERED_INPUTS = 128;

/** 整篇按动态优先级调度，同优先级 FIFO；切分、重试和缓存由翻译器自行管理。 */
export class TranslationScheduler {
  private readonly queue: Task[] = [];
  private readonly registrations = new Set<Registration>();
  // 自定义翻译器按实例串行；注销后重新注册也不能绕过尚未释放的槽位。
  private readonly busyTranslators = new WeakSet<Translator>();
  private readonly reservations = new Set<Reservation>();
  // 含已注销翻译器正在执行的任务，保证 dispose 不遗漏它们。
  private readonly tasks = new Set<Task>();
  private pumping = false;
  private notificationPending = false;
  private readonly onDemandChange?: () => void;

  constructor(options: SchedulerOptions = {}) {
    this.onDemandChange = options.onDemandChange;
  }

  /** 返回幂等注销函数；默认让已领取任务完成，abort: true 则立即取消它们，不自动重派。 */
  register(translator: Translator): (options?: { abort?: boolean }) => void {
    const load = translatorLoads.get(translator);
    if (
      [...this.registrations].some((item) => item.translator === translator)
    ) {
      throw new Error('Translator instance is already registered');
    }
    const registration: Registration = {
      translator,
      load,
      active: new Set(),
      unsubscribe: () => {},
    };
    this.registrations.add(registration);
    registration.unsubscribe =
      load?.subscribe(() => {
        if (!this.registrations.has(registration)) return;
        this.pump();
        this.notify();
      }) ?? (() => {});
    this.pump();
    this.notify();
    return (options = {}) => {
      if (this.registrations.delete(registration)) {
        registration.unsubscribe();
        // 尚未投递的原文不应在唯一匹配翻译器退出后继续下载、永久排队。
        const reservations = [...this.reservations];
        for (const reservation of reservations) {
          if (
            ![...this.registrations].some(
              (item) => !reservation.trustedOnly || item.translator.trusted,
            )
          )
            reservation.release();
        }
        this.notify();
      }
      // 也允许先平滑注销，再升级为立即停止；不响应 signal 的实现会被丢弃晚到结果。
      if (options.abort) {
        for (const task of registration.active) {
          task.controller.abort(
            new DOMException('Translator stopped', 'AbortError'),
          );
        }
      }
    };
  }

  /** 优先级变化后尝试派发并提醒供料侧；不取消或转移已经领取的整篇。 */
  refreshScheduling(): void {
    this.pump();
    this.notify();
  }

  /**
   * 每个翻译器维持约 2C 的请求工作量（含在途请求），而不是固定预取几章。
   * submit 仍允许显式超预算排队；异步取原文应先 reserveInput。
   */
  private hasCapacity(trustedOnly: boolean): boolean {
    let concurrency = 0;
    for (const { translator, load } of this.registrations) {
      if (!trustedOnly || translator.trusted)
        concurrency += load?.concurrency ?? 1;
    }
    if (!concurrency) return false;
    const limit = Math.max(MAX_BUFFERED_INPUTS, concurrency);
    if (this.countBufferedInputs(trustedOnly) >= limit) return false;

    return this.calculateAvailableCapacity().some(
      ({ trusted, remaining }) => remaining > 0 && (!trustedOnly || trusted),
    );
  }

  /** 两类输入分别限额；无处执行的受限输入不能饿死普通翻译器。 */
  private countBufferedInputs(trustedOnly: boolean): number {
    let count = 0;
    for (const { input } of this.tasks) {
      if ((input.trustedOnly ?? false) === trustedOnly) count++;
    }
    for (const reservation of this.reservations) {
      if (reservation.trustedOnly === trustedOnly) count++;
    }
    return count;
  }

  /** 在负载快照上模拟分配，不改变实际领取顺序。 */
  private calculateAvailableCapacity() {
    const available = Array.from(this.registrations, (item) => ({
      trusted: item.translator.trusted,
      load: item.load,
      remaining: Math.max(0, this.target(item) - this.pending(item)),
    }));
    const consume = (restricted: boolean, input?: TranslationTask) => {
      let selected: (typeof available)[number] | undefined;
      for (const slot of available) {
        if (!slot.remaining || (restricted && !slot.trusted)) continue;
        // 普通输入优先消耗非可信容量，同类选余额最大者，平局保留注册顺序。
        if (
          !selected ||
          (selected.trusted && !slot.trusted) ||
          (selected.trusted === slot.trusted &&
            slot.remaining > selected.remaining)
        ) {
          selected = slot;
        }
      }
      if (!selected) return;
      const estimate = input ? (selected.load?.estimate(input) ?? 1) : 1;
      selected.remaining = Math.max(
        0,
        selected.remaining - Math.max(1, estimate),
      );
    };

    // 先为受限输入保留可信容量；每类先扣排队任务，再按每份 1 扣除预留。
    for (const restricted of [true, false]) {
      for (const { input } of this.queue) {
        if ((input.trustedOnly ?? false) === restricted)
          consume(restricted, input);
      }
      for (const reservation of this.reservations) {
        if (reservation.trustedOnly === restricted) consume(restricted);
      }
    }
    return available;
  }

  /** 原子预留一份未知输入；准备中的原文也计入水位，不能只在 await 前查询需求。 */
  reserveInput(
    options: InputReservationOptions = {},
  ): InputReservation | undefined {
    const { signal, trustedOnly = false } = options;
    if (signal?.aborted || !this.hasCapacity(trustedOnly)) return undefined;
    const controller = new AbortController();
    let consumed = false;
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const release = () => {
      if (consumed) return;
      consumed = true;
      this.reservations.delete(reservation);
      cleanup();
      controller.abort(
        new DOMException('Input reservation released', 'AbortError'),
      );
      this.notify();
    };
    const abort = () => {
      controller.abort(signal?.reason);
      release();
    };
    const reservation: Reservation = { trustedOnly, release };
    this.reservations.add(reservation);
    signal?.addEventListener('abort', abort, { once: true });
    this.notify();
    return {
      signal: controller.signal,
      release,
      submit: (input) => {
        if (consumed) {
          return Promise.reject(
            controller.signal.reason ??
              new Error('Input reservation already consumed'),
          );
        }
        if (input.trustedOnly && !trustedOnly) {
          release();
          return Promise.reject(
            new Error('Trusted-only input requires a trusted-only reservation'),
          );
        }
        consumed = true;
        this.reservations.delete(reservation);
        const result = this.submit(
          { ...input, trustedOnly: trustedOnly || input.trustedOnly },
          controller.signal,
        );
        void result.then(cleanup, cleanup);
        return result;
      },
    };
  }

  private pending(item: Registration): number {
    return (
      item.load?.pending ?? Number(this.busyTranslators.has(item.translator))
    );
  }

  private target(item: Registration): number {
    return 2 * (item.load?.concurrency ?? 1);
  }

  /** 同步登记整任务，完成后返回独立译文数组；失败和取消通过拒绝结算。 */
  submit(input: TranslationTask, signal?: AbortSignal): Promise<string[]> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let resolve!: Task['resolve'];
    let reject!: Task['reject'];
    const result = new Promise<string[]>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    const task: Task = {
      input,
      controller,
      settled: false,
      progress: -1,
      cleanup: () => signal?.removeEventListener('abort', onAbort),
      resolve,
      reject,
    };
    controller.signal.addEventListener(
      'abort',
      () => {
        this.settle(task, controller.signal.reason);
        this.pump();
      },
      { once: true },
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    // 同步登记，使连续 reserveInput 时立即计入全部已提交任务。
    this.tasks.add(task);
    this.queue.push(task);
    this.pump();
    this.notify();
    return result;
  }

  /** 注销全部翻译器并取消未结算任务；之后可以重新注册并继续使用。 */
  dispose(): void {
    const registrations = [...this.registrations];
    const reservations = [...this.reservations];
    this.registrations.clear();
    for (const registration of registrations) registration.unsubscribe();
    // 取消监听器可能同步投递新任务；仅关闭调用这一刻已存在的任务。
    const pendingTasks = Array.from(this.tasks);
    for (const task of pendingTasks) {
      task.controller.abort(
        new DOMException('Translation scheduler disposed', 'AbortError'),
      );
    }
    for (const reservation of reservations) reservation.release();
    this.notify();
  }

  /** 只在匹配任务中选优先级最小者；同值保留 FIFO，不重排执行中的任务。 */
  private take(trusted: boolean): Task | undefined {
    let index = -1;
    let priority = Infinity;
    for (let i = 0; i < this.queue.length; i++) {
      const { input } = this.queue[i];
      if (input.trustedOnly && !trusted) continue;
      let value = 0;
      try {
        value = input.getPriority?.() ?? 0;
      } catch {
        // 优先级提示异常按默认值处理，不能阻塞当前任务或整个等待队列。
      }
      const next = Number.isNaN(value) ? 0 : value;
      if (index === -1 || next < priority) {
        index = i;
        priority = next;
      }
    }
    return index === -1 ? undefined : this.queue.splice(index, 1)[0];
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (const registration of this.registrations) {
        while (
          this.registrations.has(registration) &&
          registration.active.size <
            Math.max(
              MAX_BUFFERED_INPUTS,
              registration.load?.concurrency ?? 1,
            ) &&
          this.pending(registration) <
            (registration.load ? this.target(registration) : 1)
        ) {
          const task = this.take(registration.translator.trusted);
          if (!task) break;
          registration.active.add(task);
          void this.execute(registration, task);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async execute(registration: Registration, task: Task): Promise<void> {
    if (!registration.load) this.busyTranslators.add(registration.translator);
    try {
      this.progress(task, 0);
      if (task.settled) return;
      const { lines, glossary, history } = task.input;
      const text: TranslationText = { lines, glossary, history };
      const translated = await registration.translator.translate(text, {
        signal: task.controller.signal,
        onProgress: (percent) => this.progress(task, percent),
        onUpdate: task.input.onUpdate
          ? (update) => this.update(task, update)
          : undefined,
      });
      if (task.settled) return;
      const result = [...translated];
      this.progress(task, 100);
      // 进度回调可同步取消/关闭调度器，此时不可再 resolve。
      if (!task.settled) this.settle(task, undefined, result);
    } catch (error) {
      // 主动取消已由 abort 监听器同步结算。翻译器自行中断属于失败，不能让上游当作取消重新排队。
      if (task.settled) return;
      const failure = isAbortError(error)
        ? Object.assign(new Error(error.message || '翻译器请求中断'), {
            cause: error,
          })
        : error;
      this.settle(task, failure);
    } finally {
      // 即使取消实现不响应，也必须等真实调用完成后才释放槽。
      if (!registration.load)
        this.busyTranslators.delete(registration.translator);
      registration.active.delete(task);
      this.pump();
      this.notify();
    }
  }

  private settle(task: Task, error: unknown, lines?: string[]): void {
    if (task.settled) return;
    task.settled = true;
    task.cleanup();
    const index = this.queue.indexOf(task);
    if (index !== -1) this.queue.splice(index, 1);
    this.tasks.delete(task);
    if (lines !== undefined) task.resolve(lines);
    else task.reject(error);
    this.notify();
  }

  private update(task: Task, update: TranslationUpdate): void {
    if (task.settled) return;
    try {
      task.input.onUpdate?.(
        update.status === 'completed'
          ? { ...update, lines: [...update.lines] }
          : { ...update },
      );
    } catch {
      // 观察者异常或对预览数组的修改不影响真实译文和任务结算。
    }
  }

  private progress(task: Task, percent: number): void {
    if (task.settled || !Number.isFinite(percent)) return;
    const value = Math.max(0, Math.min(100, percent));
    if (value <= task.progress) return;
    task.progress = value;
    try {
      task.input.onProgress?.(value);
    } catch {
      // 观察回调隔离：调用方异常不改变翻译结果或调度槽生命周期。
    }
  }

  private notify(): void {
    if (!this.onDemandChange || this.notificationPending) return;
    this.notificationPending = true;
    queueMicrotask(() => {
      this.notificationPending = false;
      try {
        this.onDemandChange?.();
      } catch {
        // 需求提示不属于任务结算，隔离调用方异常。
      }
    });
  }
}
