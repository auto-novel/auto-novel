import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { TranslationScheduler, type SchedulerOptions } from '../src/scheduler';
import { translatorLoads, type TranslatorLoad } from '../src/scheduling';
import type {
  TranslationExecution,
  TranslationUpdate,
  Translator,
} from '../src/types';
import { deferred } from './helpers';

const schedulers: TranslationScheduler[] = [];
afterEach(() =>
  schedulers.splice(0).forEach((scheduler) => scheduler.dispose()),
);

function scheduler(options?: SchedulerOptions) {
  const instance = new TranslationScheduler(options);
  schedulers.push(instance);
  return instance;
}

function withLoad(
  translator: Translator,
  concurrency: number,
  pending: () => number,
  options: Partial<Pick<TranslatorLoad, 'estimate' | 'subscribe'>> = {},
): Translator {
  translatorLoads.set(translator, {
    concurrency,
    get pending() {
      return pending();
    },
    estimate: () => 1,
    subscribe: () => () => {},
    ...options,
  });
  return translator;
}

function canReserve(instance: TranslationScheduler) {
  const reservation = instance.reserveInput();
  reservation?.release();
  return reservation !== undefined;
}

const echo: Translator = {
  trusted: false,
  translate: async ({ lines }) => lines,
};

describe('TranslationScheduler', () => {
  describe('任务归属与调度顺序', () => {
    it('整任务固定归属，按 FIFO 领取，默认一槽，submit 等完成且可超预算排队', async () => {
      const instance = scheduler();
      const gate = deferred<readonly string[]>();
      const first = vi.fn<Translator['translate']>(() => gate.promise);
      const unregister = instance.register({
        trusted: false,
        translate: first,
      });
      const original = ['甲', '', '<图片>x', '乙'];
      const result = instance.submit({ lines: original });
      const second = instance.submit({ lines: ['丙'] });
      const third = instance.submit({ lines: ['丁'] });
      expect(first).toHaveBeenCalledOnce();
      expect(first.mock.calls[0]?.[0]).toEqual({ lines: original });
      expect(instance.reserveInput()).toBeUndefined();
      unregister();
      const next = vi.fn(echo.translate);
      instance.register({ trusted: false, translate: next });
      await expect(second).resolves.toEqual(['丙']);
      await expect(third).resolves.toEqual(['丁']);
      expect(next.mock.calls.map(([text]) => text.lines)).toEqual([
        ['丙'],
        ['丁'],
      ]);
      const translated = ['一', '', '<图片>x', '二'];
      gate.resolve(translated);
      const settled = await result;
      expect(settled).toEqual(translated);
      expect(settled).not.toBe(translated);
      expect(first).toHaveBeenCalledOnce();
    });

    it.each([false, true])(
      '同实例重新注册后等待旧调用真正结束再派发（立即取消：%s）',
      async (abort) => {
        const instance = scheduler();
        const gate = deferred<string[]>();
        const translate = vi
          .fn(echo.translate)
          .mockReturnValueOnce(gate.promise);
        const translator = { trusted: false, translate };
        const unregister = instance.register(translator);
        const first = instance.submit({ lines: ['甲'] });
        unregister({ abort });
        if (abort)
          await expect(first).rejects.toMatchObject({ name: 'AbortError' });

        instance.register(translator);
        const second = instance.submit({ lines: ['乙'] });
        const callsBeforeRelease = translate.mock.calls.length;
        const capacityBeforeRelease = canReserve(instance);
        gate.resolve(['一']);
        if (!abort) await expect(first).resolves.toEqual(['一']);
        await expect(second).resolves.toEqual(['乙']);
        expect(callsBeforeRelease).toBe(1);
        expect(capacityBeforeRelease).toBe(false);
      },
    );

    it('动态优先级只影响等待任务，同值 FIFO、NaN 按零，并保留可信约束', async () => {
      const changed = vi.fn();
      const instance = scheduler({ onDemandChange: changed });
      const gate = deferred<readonly string[]>();
      const translate = vi.fn<Translator['translate']>(({ lines }) =>
        lines[0] === '执行中' ? gate.promise : Promise.resolve(lines),
      );
      instance.register({ trusted: false, translate });
      const active = instance.submit({
        lines: ['执行中'],
        getPriority: () => Infinity,
      });
      let priority = 2;
      const queued = [
        instance.submit({ lines: ['同值一'], getPriority: () => 0 }),
        instance.submit({ lines: ['提到最前'], getPriority: () => priority }),
        instance.submit({ lines: ['默认'] }),
        instance.submit({ lines: ['NaN'], getPriority: () => NaN }),
        instance.submit({ lines: ['最后'], getPriority: () => Infinity }),
      ];
      const restricted = instance.submit({
        lines: ['受限'],
        trustedOnly: true,
        getPriority: () => -Infinity,
      });
      await Promise.resolve();
      changed.mockClear();
      priority = -1;
      instance.refreshScheduling();
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(translate).toHaveBeenCalledOnce();
      gate.resolve(['完成']);
      await Promise.all([active, ...queued]);
      expect(translate.mock.calls.map(([text]) => text.lines[0])).toEqual([
        '执行中',
        '提到最前',
        '同值一',
        '默认',
        'NaN',
        '最后',
      ]);
      instance.register({ ...echo, trusted: true });
      await expect(restricted).resolves.toEqual(['受限']);
    });

    it.each([false, true])(
      '优先级回调抛错按零处理，不阻塞提交或后续调度（先注册：%s）',
      async (registerFirst) => {
        const instance = scheduler();
        const translate = vi.fn(echo.translate);
        const translator = { trusted: false, translate };
        if (registerFirst) instance.register(translator);
        const tasks = [
          instance.submit({
            lines: ['异常优先级'],
            getPriority: () => {
              throw new Error('priority failed');
            },
          }),
          instance.submit({ lines: ['高优先级'], getPriority: () => -1 }),
          instance.submit({ lines: ['默认优先级'] }),
        ];
        if (!registerFirst) instance.register(translator);
        await expect(Promise.all(tasks)).resolves.toEqual([
          ['异常优先级'],
          ['高优先级'],
          ['默认优先级'],
        ]);
        expect(translate.mock.calls.map(([text]) => text.lines[0])).toEqual(
          registerFirst
            ? ['异常优先级', '高优先级', '默认优先级']
            : ['高优先级', '异常优先级', '默认优先级'],
        );
        await expect(instance.submit({ lines: ['后续任务'] })).resolves.toEqual(
          ['后续任务'],
        );
      },
    );

    it('从翻译器剩余工作量领取整篇，并发完成不改变等待 FIFO', async () => {
      const instance = scheduler();
      const gates = Array.from({ length: 4 }, () => deferred<string[]>());
      let active = 0;
      const translate = vi.fn<Translator['translate']>(
        (): Promise<string[]> => {
          active++;
          return gates[translate.mock.calls.length - 1].promise.finally(
            () => active--,
          );
        },
      );
      instance.register(
        withLoad({ trusted: true, translate }, 2, () => active * 2, {
          estimate: () => 2,
        }),
      );
      const tasks = ['甲', '乙', '丙', '丁'].map((line) =>
        instance.submit({ lines: [line] }),
      );
      expect(translate).toHaveBeenCalledTimes(2);
      expect(instance.reserveInput()).toBeUndefined();
      gates[1].resolve(['二']);
      await tasks[1];
      expect(translate).toHaveBeenCalledTimes(3);
      gates[0].resolve(['一']);
      await tasks[0];
      expect(translate.mock.calls.map(([text]) => text.lines[0])).toEqual([
        '甲',
        '乙',
        '丙',
        '丁',
      ]);
      gates[2].resolve(['三']);
      gates[3].resolve(['四']);
      await Promise.all(tasks);
      expect(canReserve(instance)).toBe(true);
    });

    it('信任感知需求，无匹配受限任务等待，受限队首不阻塞普通 worker', async () => {
      const instance = scheduler();
      const local = vi.fn(echo.translate);
      instance.register({ trusted: false, translate: local });
      const remote = instance.submit({ lines: ['远程'], trustedOnly: true });
      expect(instance.reserveInput({ trustedOnly: true })).toBeUndefined();
      expect(canReserve(instance)).toBe(true);
      await expect(instance.submit({ lines: ['本地'] })).resolves.toEqual([
        '本地',
      ]);
      const gate = deferred<string[]>();
      const trusted = vi.fn(() => gate.promise);
      instance.register({ trusted: true, translate: trusted });
      const waiting = instance.submit({
        lines: ['受限等待'],
        trustedOnly: true,
      });
      expect(instance.reserveInput({ trustedOnly: true })).toBeUndefined();
      expect(canReserve(instance)).toBe(true);
      await expect(instance.submit({ lines: ['另一本地'] })).resolves.toEqual([
        '另一本地',
      ]);
      gate.resolve(['远程译文']);
      await Promise.all([remote, waiting]);
      expect(local.mock.calls.map(([text]) => text.lines[0])).toEqual([
        '本地',
        '另一本地',
      ]);
      expect(trusted).toHaveBeenCalledTimes(2);
    });
  });

  describe('需求反馈与输入预留', () => {
    it('不透明翻译器默认一篇执行一篇缓冲，需求通知合并且异常隔离', async () => {
      const changed = vi.fn(() => {
        throw new Error('observer');
      });
      const instance = scheduler({ onDemandChange: changed });
      expect(instance.reserveInput()).toBeUndefined();
      const gate = deferred<string[]>();
      const unregister = instance.register({
        trusted: true,
        translate: () => gate.promise,
      });
      expect(canReserve(instance)).toBe(true);
      const first = instance.submit({ lines: ['甲'] });
      expect(canReserve(instance)).toBe(true);
      const second = instance.submit({ lines: ['乙'] });
      expect(instance.reserveInput()).toBeUndefined();
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      gate.resolve(['译']);
      await Promise.all([first, second]);
      expect(canReserve(instance)).toBe(true);
      unregister();
      await Promise.resolve();
      expect(instance.reserveInput()).toBeUndefined();
      expect(changed.mock.calls.length).toBeGreaterThan(1);
    });

    it('工作量下降即可通知补货，无须等整章完成；预留名额计入需求', async () => {
      let pending = 8;
      let changed!: () => void;
      const unsubscribe = vi.fn();
      const demand = vi.fn();
      const instance = scheduler({ onDemandChange: demand });
      const unregister = instance.register(
        withLoad({ ...echo }, 2, () => pending, {
          subscribe: (listener) => {
            changed = listener;
            return unsubscribe;
          },
        }),
      );
      await Promise.resolve();
      demand.mockClear();
      expect(instance.reserveInput()).toBeUndefined();
      pending = 3;
      changed();
      await Promise.resolve();
      expect(demand).toHaveBeenCalledOnce();
      const reserved = instance.reserveInput()!;
      expect(reserved).toBeDefined();
      expect(instance.reserveInput()).toBeUndefined();
      reserved.release();
      expect(reserved.signal.aborted).toBe(true);
      expect(canReserve(instance)).toBe(true);
      unregister();
      expect(unsubscribe).toHaveBeenCalledOnce();
      await Promise.resolve();
      demand.mockClear();
      changed();
      await Promise.resolve();
      expect(demand).not.toHaveBeenCalled();
    });

    it('固定2C工作量预算，异步准备中的预留和已提交任务共用预算', async () => {
      const gate = deferred<readonly string[]>();
      let pending = 0;
      const instance = scheduler();
      instance.register(
        withLoad(
          {
            trusted: true,
            translate: () => {
              pending++;
              return gate.promise;
            },
          },
          2,
          () => pending,
        ),
      );
      // 容量2对应工作量预算4；准备中的原文和投递后的工作量共用水位。
      const [first, ...reserved] = Array.from({ length: 4 }, () =>
        instance.reserveInput()!,
      );
      await Promise.resolve();
      expect(instance.reserveInput()).toBeUndefined();
      const translated = first.submit({ lines: ['甲'] });
      expect(instance.reserveInput()).toBeUndefined();
      reserved.forEach((reservation) => reservation.release());
      expect(canReserve(instance)).toBe(true);
      first.release(); // 已消费的预留不能取消正在翻译的任务。
      expect(first.signal.aborted).toBe(false);
      gate.resolve(['译']);
      await expect(translated).resolves.toEqual(['译']);
      await expect(first.submit({ lines: ['重复'] })).rejects.toThrow(
        'already consumed',
      );
    });

    it('预留按可信容量计数，外部取消和 dispose 释放名额且禁止晚到提交', async () => {
      const instance = scheduler();
      instance.register(echo);
      expect(instance.reserveInput({ trustedOnly: true })).toBeUndefined();
      const wrongRoute = instance.reserveInput()!;
      await expect(
        wrongRoute.submit({ lines: ['受限'], trustedOnly: true }),
      ).rejects.toThrow('trusted-only reservation');
      expect(wrongRoute.signal.aborted).toBe(true);
      const controller = new AbortController();
      const first = instance.reserveInput({ signal: controller.signal })!;
      controller.abort(new Error('停止准备'));
      expect(first.signal.reason).toEqual(new Error('停止准备'));
      await expect(first.submit({ lines: ['晚到'] })).rejects.toThrow(
        '停止准备',
      );
      const next = instance.reserveInput()!;
      instance.dispose();
      expect(next.signal.aborted).toBe(true);
      await expect(next.submit({ lines: ['晚到'] })).rejects.toMatchObject({
        name: 'AbortError',
      });
      instance.register(echo);
      expect(canReserve(instance)).toBe(true);
    });

    it('唯一匹配翻译器注销会取消原文准备，受限队列达到上限也不饿死普通供料', async () => {
      const instance = scheduler();
      instance.register(echo);
      const unregister = instance.register({ ...echo, trusted: true });
      const reservation = instance.reserveInput({ trustedOnly: true })!;
      unregister();
      expect(reservation.signal.aborted).toBe(true);
      const controllers = Array.from(
        { length: 128 },
        () => new AbortController(),
      );
      const queued = controllers.map((controller) => {
        const result = instance.submit(
          { lines: ['受限'], trustedOnly: true },
          controller.signal,
        );
        void result.catch(() => {});
        return result;
      });
      expect(instance.reserveInput({ trustedOnly: true })).toBeUndefined();
      expect(canReserve(instance)).toBe(true);
      await expect(
        instance.reserveInput()!.submit({ lines: ['本地'] }),
      ).resolves.toEqual(['本地']);
      controllers.forEach((controller) => controller.abort());
      await Promise.allSettled(queued);
    });
  });

  describe('取消、结算与注册生命周期', () => {
    it.each([false, true])(
      '取消等待任务及已取消信号不调用翻译器，不影响其余顺序（无匹配：%s）',
      async (trustedOnly) => {
        const instance = scheduler();
        const gate = deferred<readonly string[]>();
        const translate = vi.fn<Translator['translate']>(({ lines }) =>
          lines[0] === '甲' ? gate.promise : Promise.resolve(lines),
        );
        instance.register({ trusted: false, translate });
        const first = instance.submit({ lines: ['甲'] });
        const controller = new AbortController();
        const cancelled = instance.submit(
          { lines: ['乙'], trustedOnly },
          controller.signal,
        );
        const last = instance.submit({ lines: ['丙'] });
        const rejected = expect(cancelled).rejects.toMatchObject({
          name: 'AbortError',
        });
        controller.abort();
        await rejected;
        await expect(
          instance.submit({ lines: ['已取消'] }, controller.signal),
        ).rejects.toMatchObject({ name: 'AbortError' });
        gate.resolve(['译甲']);
        await expect(first).resolves.toEqual(['译甲']);
        await expect(last).resolves.toEqual(['丙']);
        expect(translate.mock.calls.map(([text]) => text.lines[0])).toEqual([
          '甲',
          '丙',
        ]);
      },
    );

    it('不响应取消也及时拒绝，丢弃晚到进度结果，真实完成前不释放槽', async () => {
      const instance = scheduler();
      const gate = deferred<string[]>();
      let execution!: TranslationExecution;
      const translate = vi.fn<Translator['translate']>((text, current) => {
        execution = current;
        return text.lines[0] === '甲' ? gate.promise : Promise.resolve(['二']);
      });
      instance.register({ trusted: true, translate });
      const controller = new AbortController();
      const progress = vi.fn();
      const update = vi.fn();
      const first = instance.submit(
        { lines: ['甲'], onProgress: progress, onUpdate: update },
        controller.signal,
      );
      const rejected = expect(first).rejects.toMatchObject({
        name: 'AbortError',
      });
      const second = instance.submit({ lines: ['乙'] });
      controller.abort();
      await rejected;
      expect(execution.signal.aborted).toBe(true);
      execution.onProgress(80);
      execution.onUpdate?.({
        status: 'completed',
        start: 0,
        end: 1,
        lines: ['晚到译文'],
      });
      expect(progress.mock.calls).toEqual([[0]]);
      expect(update).not.toHaveBeenCalled();
      expect(instance.reserveInput()).toBeUndefined();
      expect(translate).toHaveBeenCalledOnce();
      gate.resolve(['晚到']);
      await expect(second).resolves.toEqual(['二']);
      expect(progress.mock.calls).toEqual([[0]]);
      expect(update).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      '立即停止取消所有已领取任务，不重派、不影响等待任务（先平滑注销：%s）',
      async (gracefulFirst) => {
        const instance = scheduler();
        const gate = deferred<readonly string[]>();
        const executions: TranslationExecution[] = [];
        const progress = vi.fn();
        let running = 0;
        const translate = vi.fn<Translator['translate']>((_, execution) => {
          executions.push(execution);
          running++;
          return gate.promise.finally(() => running--);
        });
        const unsubscribe = vi.fn();
        const unregister = instance.register(
          withLoad({ trusted: false, translate }, 1, () => running, {
            subscribe: () => unsubscribe,
          }),
        );
        const active = ['甲', '乙'].map((line) =>
          instance.submit({ lines: [line], onProgress: progress }),
        );
        const queued = instance.submit({ lines: ['等待'] });
        const rejected = Promise.all(
          active.map((task) =>
            expect(task).rejects.toMatchObject({ name: 'AbortError' }),
          ),
        );
        expect(translate).toHaveBeenCalledTimes(2);
        if (gracefulFirst) {
          unregister();
          expect(executions.every(({ signal }) => !signal.aborted)).toBe(true);
        }
        unregister({ abort: true });
        unregister({ abort: true });
        await rejected;
        expect(unsubscribe).toHaveBeenCalledOnce();
        expect(executions.every(({ signal }) => signal.aborted)).toBe(true);
        executions.forEach(({ onProgress }) => onProgress(80));
        expect(progress.mock.calls).toEqual([[0], [0]]);
        instance.register(echo);
        await expect(queued).resolves.toEqual(['等待']);
        gate.resolve(['晚到']);
        await vi.waitFor(() => expect(running).toBe(0));
        expect(translate).toHaveBeenCalledTimes(2);
        expect(progress.mock.calls).toEqual([[0], [0]]);
      },
    );

    it('dispose 包括已注销仍执行的任务及等待任务，之后可重新注册使用', async () => {
      const instance = scheduler();
      const gate = deferred<string[]>();
      let execution!: TranslationExecution;
      const unregister = instance.register({
        trusted: false,
        translate: (_, current) => {
          execution = current;
          return gate.promise;
        },
      });
      const active = instance.submit({ lines: ['甲'] });
      unregister();
      const queued = instance.submit({ lines: ['乙'] });
      const rejected = Promise.all(
        [active, queued].map((task) =>
          expect(task).rejects.toMatchObject({ name: 'AbortError' }),
        ),
      );
      instance.dispose();
      await rejected;
      expect(execution.signal.aborted).toBe(true);
      expect(instance.reserveInput()).toBeUndefined();
      instance.register(echo);
      await expect(instance.submit({ lines: ['丙'] })).resolves.toEqual(['丙']);
      gate.resolve(['晚到']);
    });

    it('失败不补100也不自动重试，失败后继续领取下一任务', async () => {
      const instance = scheduler();
      const failure = new Error('失败');
      const translate = vi.fn<Translator['translate']>(
        async (_, { onProgress }) => {
          onProgress(40);
          if (translate.mock.calls.length === 1) throw failure;
          onProgress(120);
          return ['成功'];
        },
      );
      instance.register({ trusted: true, translate });
      const progress = vi.fn();
      const first = instance.submit({ lines: ['甲'], onProgress: progress });
      const second = instance.submit({ lines: ['乙'] });
      await expect(first).rejects.toBe(failure);
      await expect(second).resolves.toEqual(['成功']);
      expect(progress.mock.calls).toEqual([[0], [40]]);
      expect(translate).toHaveBeenCalledTimes(2);
    });
  });

  describe('进度与更新通知', () => {
    it('进度有限、范围夹取、单调，成功补100；回调错误不影响任务', async () => {
      const instance = scheduler();
      instance.register({
        trusted: false,
        translate: async (_, { onProgress }) => {
          [NaN, Infinity, -20, 20, 10, 20, 70].forEach(onProgress);
          return ['译'];
        },
      });
      const progress = vi.fn(() => {
        throw new Error('observer');
      });
      await expect(
        instance.submit({ lines: ['甲'], onProgress: progress }),
      ).resolves.toEqual(['译']);
      expect(progress.mock.calls).toEqual([[0], [20], [70], [100]]);
    });

    it.each(['completed', 'failed'] as const)(
      '透传自定义翻译器 %s 更新，隔离观察异常与译文数组，结算后不再通知',
      async (status) => {
        const instance = scheduler();
        const lines = ['译文'];
        const failure = new Error('具体失败原因');
        const event: TranslationUpdate =
          status === 'completed'
            ? { status, start: 0, end: 1, lines }
            : { status, start: 0, end: 1, error: failure };
        let execution!: TranslationExecution;
        instance.register({
          trusted: false,
          translate: async (_, current) => {
            execution = current;
            current.onUpdate?.(event);
            if (status === 'failed') throw failure;
            return lines;
          },
        });
        const update = vi.fn((received: TranslationUpdate) => {
          if (received.status === 'completed') {
            (received.lines as string[])[0] = '观察侧修改';
          }
          throw new Error('observer');
        });
        const result = instance.submit({ lines: ['原文'], onUpdate: update });
        if (status === 'completed') {
          await expect(result).resolves.toEqual(['译文']);
        } else {
          await expect(result).rejects.toBe(failure);
        }
        expect(update).toHaveBeenCalledOnce();
        const received = update.mock.calls[0]![0];
        expect(received).toMatchObject({ status, start: 0, end: 1 });
        if (received.status === 'completed') {
          expect(received.lines).not.toBe(lines);
          expect(lines).toEqual(['译文']);
        } else {
          expect(received.error).toBe(failure);
        }
        execution.onUpdate?.(event);
        expect(update).toHaveBeenCalledOnce();
      },
    );
  });
});
