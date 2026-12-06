import { describe, expect, it, vi } from 'vite-plus/test';

import type { SegmentBackend } from '../../src/segment/types';
import type { TranslationUpdate } from '../../src/types';
import { SegmentExecutor } from '../../src/segment/executor';
import { deferred } from '../helpers';

const execution = () => ({
  signal: new AbortController().signal,
  onProgress: vi.fn(),
  onUpdate: vi.fn<(update: TranslationUpdate) => void>(),
});
const createBackend = (): SegmentBackend => ({
  translate: vi.fn(async ({ lines }) => lines.map(() => '译文')),
});

describe('整任务分段执行器', () => {
  describe('分段与复用', () => {
    it('默认最多30行，传递前文术语，并按完成原文行数报告进度', async () => {
      const backend = createBackend();
      const run = execution();
      const lines = Array.from({ length: 31 }, () => '原文');
      await expect(
        new SegmentExecutor().translate(
          backend,
          {
            lines,
            glossary: { 原文: '译文', 无关: '其他' },
          },
          run,
        ),
      ).resolves.toEqual(lines.map(() => '译文'));
      expect(backend.translate).toHaveBeenCalledTimes(2);
      expect(backend.translate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          lines: ['原文'],
          context: expect.objectContaining({
            previousSource: lines.slice(0, 30).join('\n'),
            glossary: { 原文: '译文' },
          }),
        }),
      );
      expect(run.onProgress.mock.calls.flat()).toEqual([
        0,
        (30 / 31) * 100,
        100,
      ]);
    });

    it('复用有效历史和缓存，拒绝坏缓存，保留空行图片并恢复格式', async () => {
      const backend = createBackend();
      backend.getCacheKey = ({ lines }) => lines[0];
      const cache = {
        get: vi.fn(async (key: string) =>
          key === '  「乙」' ? ['缓存'] : ['坏\n缓存'],
        ),
        set: vi.fn(async () => {}),
      };
      const run = execution();
      const lines = ['甲', '  「乙」', '', '<图片>url', '丙'];
      const executor = new SegmentExecutor({ segmentLength: 1, cache });
      await expect(
        executor.translate(
          backend,
          {
            lines,
            history: { lines, translatedLines: ['历史'], glossary: {} },
          },
          run,
        ),
      ).resolves.toEqual(['历史', '  「缓存」', '', '<图片>url', '译文']);
      expect(backend.translate).toHaveBeenCalledOnce();
      expect(cache.get).toHaveBeenCalledTimes(2);
      expect(cache.set).toHaveBeenCalledWith('丙', ['译文']);
      expect(run.onProgress.mock.calls.flat()).toEqual([
        0, 20, 40, 60, 80, 100,
      ]);
      expect(
        run.onUpdate.mock.calls
          .map(([event]) => event)
          .sort((a, b) => a.start - b.start),
      ).toEqual([
        { status: 'completed', start: 0, end: 1, lines: ['历史'] },
        { status: 'completed', start: 1, end: 2, lines: ['  「缓存」'] },
        { status: 'completed', start: 2, end: 3, lines: [''] },
        { status: 'completed', start: 3, end: 4, lines: ['<图片>url'] },
        { status: 'completed', start: 4, end: 5, lines: ['译文'] },
      ]);
    });
  });

  describe('请求并发与工作量', () => {
    it('实例共享并发槽，取消不提前释放忽略signal的在途请求', async () => {
      const first = deferred<readonly string[]>();
      const backend = createBackend();
      backend.translate = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue(['译乙']);
      const executor = new SegmentExecutor({ segmentLength: 1 });
      const controller = new AbortController();
      const run = { ...execution(), signal: controller.signal };
      const cancelled = executor.translate(
        backend,
        { lines: ['甲', '丙'] },
        run,
      );
      expect(executor.pending).toBe(2);
      const rejection = expect(cancelled).rejects.toMatchObject({
        name: 'AbortError',
      });
      await vi.waitFor(() => expect(backend.translate).toHaveBeenCalledOnce());
      controller.abort();
      expect(executor.pending).toBe(1);
      await rejection;
      const next = executor.translate(backend, { lines: ['乙'] }, execution());
      expect(executor.pending).toBe(2);
      await Promise.resolve();
      await Promise.resolve();
      expect(backend.translate).toHaveBeenCalledOnce();
      first.resolve(['译甲']);
      await expect(next).resolves.toEqual(['译乙']);
      expect(backend.translate).toHaveBeenCalledTimes(2);
      expect(run.onProgress.mock.calls.flat()).toEqual([0]);
      expect(run.onUpdate).not.toHaveBeenCalled();
      expect(executor.pending).toBe(0);
    });

    it('多任务共享请求并发，乱序完成仍按各自原文顺序返回', async () => {
      const gates = new Map(
        ['甲', '乙', '丙', '丁'].map(
          (line) => [line, deferred<readonly string[]>()] as const,
        ),
      );
      let active = 0;
      let peak = 0;
      const backend = createBackend();
      backend.translate = vi.fn(async ({ lines }) => {
        peak = Math.max(peak, ++active);
        try {
          return await gates.get(lines[0])!.promise;
        } finally {
          active--;
        }
      });
      const executor = new SegmentExecutor({
        segmentLength: 1,
        requestConcurrency: 2,
      });
      const run = execution();
      const first = executor.translate(
        backend,
        { lines: ['甲', '乙', '丙'] },
        run,
      );
      expect(executor.pending).toBe(3);
      const second = executor.translate(
        backend,
        { lines: ['丁'] },
        execution(),
      );
      expect(executor.pending).toBe(4);
      await vi.waitFor(() =>
        expect(backend.translate).toHaveBeenCalledTimes(2),
      );
      gates.get('乙')!.resolve(['译乙']);
      await vi.waitFor(() =>
        expect(backend.translate).toHaveBeenCalledTimes(3),
      );
      gates.get('丙')!.resolve(['译丙']);
      await vi.waitFor(() =>
        expect(backend.translate).toHaveBeenCalledTimes(4),
      );
      gates.get('丁')!.resolve(['译丁']);
      await expect(second).resolves.toEqual(['译丁']);
      gates.get('甲')!.resolve(['译甲']);
      await expect(first).resolves.toEqual(['译甲', '译乙', '译丙']);
      expect(peak).toBe(2);
      expect(run.onUpdate.mock.calls.map(([event]) => event)).toEqual([
        { status: 'completed', start: 1, end: 2, lines: ['译乙'] },
        { status: 'completed', start: 2, end: 3, lines: ['译丙'] },
        { status: 'completed', start: 0, end: 1, lines: ['译甲'] },
      ]);
    });

    it('按分段数估算工作量，空输入至少为1', () => {
      const executor = new SegmentExecutor();
      expect(executor.estimate({ lines: Array(120).fill('原文') })).toBe(4);
      expect(executor.estimate({ lines: [] })).toBe(1);
      expect(executor.estimate({ lines: ['长'.repeat(2000), '短'] })).toBe(2);
    });

    it('慢缓存读写均不占后台请求槽', async () => {
      const read = deferred<readonly string[] | undefined>();
      const write = deferred<void>();
      const backend = createBackend();
      backend.getCacheKey = ({ lines }) => lines[0];
      const cache = {
        get: vi.fn(async (key: string) =>
          key === '甲' ? read.promise : undefined,
        ),
        set: vi.fn(async (key: string) =>
          key === '甲' ? write.promise : undefined,
        ),
      };
      const executor = new SegmentExecutor({ cache });
      const run = execution();
      let settled = false;
      const first = executor
        .translate(backend, { lines: ['甲'] }, run)
        .then((lines) => {
          settled = true;
          return lines;
        });
      await expect(
        executor.translate(backend, { lines: ['乙'] }, execution()),
      ).resolves.toEqual(['译文']);
      read.resolve(undefined);
      await vi.waitFor(() =>
        expect(cache.set).toHaveBeenCalledWith('甲', ['译文']),
      );
      expect(settled).toBe(false);
      expect(run.onUpdate).toHaveBeenCalledExactlyOnceWith({
        status: 'completed',
        start: 0,
        end: 1,
        lines: ['译文'],
      });
      await expect(
        executor.translate(backend, { lines: ['丙'] }, execution()),
      ).resolves.toEqual(['译文']);
      write.resolve();
      await expect(first).resolves.toEqual(['译文']);
    });

    it('工作量通知按微任务合并、隔离异常并支持取消订阅', async () => {
      const first = deferred<readonly string[]>();
      const second = deferred<readonly string[]>();
      const backend = createBackend();
      backend.translate = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const executor = new SegmentExecutor({ segmentLength: 1 });
      const observer = vi.fn();
      const removed = vi.fn();
      executor.subscribe(() => {
        throw new Error('观察者失败');
      });
      const unsubscribe = executor.subscribe(observer);
      executor.subscribe(removed)();
      const result = executor.translate(
        backend,
        { lines: ['甲', '乙'] },
        execution(),
      );
      expect(observer).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(observer).toHaveBeenCalledOnce();
      expect(removed).not.toHaveBeenCalled();
      first.resolve(['译甲']);
      await vi.waitFor(() => expect(executor.pending).toBe(1));
      expect(observer.mock.calls.length).toBeGreaterThan(1);
      unsubscribe();
      const calls = observer.mock.calls.length;
      second.resolve(['译乙']);
      await expect(result).resolves.toEqual(['译甲', '译乙']);
      await Promise.resolve();
      expect(observer).toHaveBeenCalledTimes(calls);
    });
  });

  describe('失败、取消与更新隔离', () => {
    it('任何分段失败均拒绝整任务，及时取消兄弟分段且不补100', async () => {
      const pending = deferred<readonly string[]>();
      const backend = createBackend();
      const failure = new Error('失败');
      let siblingSignal: AbortSignal | undefined;
      backend.translate = vi.fn(async ({ lines, signal }) => {
        if (lines[0] === '甲') throw failure;
        siblingSignal = signal;
        return pending.promise;
      });
      const run = execution();
      const executor = new SegmentExecutor({
        segmentLength: 1,
        requestConcurrency: 2,
      });
      await expect(
        executor.translate(backend, { lines: ['甲', '乙', '丙'] }, run),
      ).rejects.toBe(failure);
      expect(siblingSignal?.aborted).toBe(true);
      expect(backend.translate).toHaveBeenCalledTimes(2);
      expect(run.onProgress.mock.calls.flat()).toEqual([0]);
      expect(run.onUpdate).toHaveBeenCalledExactlyOnceWith({
        status: 'failed',
        start: 0,
        end: 1,
        error: failure,
      });
      pending.resolve(['译乙']);
      await vi.waitFor(() => expect(executor.pending).toBe(0));
      expect(run.onUpdate).toHaveBeenCalledOnce();
    });

    it.each([true, false])(
      '重试和降级过程中不误报失败，只通知最终结果（降级成功：%s）',
      async (success) => {
        const failure = new Error('降级也失败');
        const backend: SegmentBackend = {
          translate: vi.fn(async () => []),
          fallback: vi.fn(async () => {
            if (!success) throw failure;
            return ['译文'];
          }),
        };
        const run = execution();
        const result = new SegmentExecutor().translate(
          backend,
          { lines: ['甲'] },
          run,
        );
        if (success) {
          await expect(result).resolves.toEqual(['译文']);
          expect(run.onUpdate).toHaveBeenCalledExactlyOnceWith({
            status: 'completed',
            start: 0,
            end: 1,
            lines: ['译文'],
          });
        } else {
          await expect(result).rejects.toBe(failure);
          expect(run.onUpdate).toHaveBeenCalledExactlyOnceWith({
            status: 'failed',
            start: 0,
            end: 1,
            error: failure,
          });
        }
        expect(backend.translate).toHaveBeenCalledTimes(3);
        expect(backend.fallback).toHaveBeenCalledOnce();
      },
    );

    it('预览回调可抛错或修改预览数组，但不影响真实译文和缓存', async () => {
      const backend = createBackend();
      backend.getCacheKey = () => 'key';
      const cache = {
        get: vi.fn(async () => undefined),
        set: vi.fn(async () => {}),
      };
      const run = execution();
      run.onUpdate.mockImplementation((event) => {
        if (event.status === 'completed') (event.lines as string[])[0] = '改坏';
        throw new Error('观察者异常');
      });
      await expect(
        new SegmentExecutor({ cache }).translate(
          backend,
          { lines: ['甲'] },
          run,
        ),
      ).resolves.toEqual(['译文']);
      expect(cache.set).toHaveBeenCalledWith('key', ['译文']);
      expect(run.onUpdate).toHaveBeenCalledOnce();
    });

    it('预览回调中同步取消，不写缓存、不追加进度或失败通知', async () => {
      const backend = createBackend();
      backend.getCacheKey = () => 'key';
      const cache = {
        get: vi.fn(async () => undefined),
        set: vi.fn(async () => {}),
      };
      const controller = new AbortController();
      const run = { ...execution(), signal: controller.signal };
      run.onUpdate.mockImplementation(() => controller.abort());
      await expect(
        new SegmentExecutor({ cache }).translate(
          backend,
          { lines: ['甲'] },
          run,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(run.onUpdate).toHaveBeenCalledOnce();
      expect(run.onUpdate.mock.calls[0][0].status).toBe('completed');
      expect(cache.set).not.toHaveBeenCalled();
      expect(run.onProgress.mock.calls.flat()).toEqual([0]);
    });
  });

  describe('输入与配置边界', () => {
    it('空输入完成100，预取消输入不开始执行', async () => {
      const backend = createBackend();
      const run = execution();
      const executor = new SegmentExecutor();
      await expect(
        executor.translate(backend, { lines: [] }, run),
      ).resolves.toEqual([]);
      expect(run.onProgress).toHaveBeenCalledExactlyOnceWith(100);
      const controller = new AbortController();
      controller.abort();
      await expect(
        executor.translate(
          backend,
          { lines: [] },
          {
            ...run,
            signal: controller.signal,
          },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(backend.translate).not.toHaveBeenCalled();
    });

    it('并发与分段长度必须为正安全整数', () => {
      for (const value of [
        0,
        -1,
        1.5,
        Number.NaN,
        Infinity,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        expect(
          () => new SegmentExecutor({ requestConcurrency: value }),
        ).toThrow(RangeError);
        expect(() => new SegmentExecutor({ segmentLength: value })).toThrow(
          RangeError,
        );
      }
    });
  });
});
