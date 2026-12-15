import type { TranslationExecution, TranslationText } from '@/types';
import { Executor } from '../base';
import type { Segment, SegmentExecutorOptions, SegmentBackend } from './types';
import { attemptTranslation } from './attempt';
import {
  mergeTranslatedLines,
  postprocessTranslationLines,
  splitPassthroughLines,
} from '@/lines';
import { assembleSegments, segmentLines } from './split';
import { TranslationRejected } from '@/errors';

/** 分段策略仅在请求期间持槽，缓存和重试间隙不占槽。 */
export class SegmentExecutor extends Executor {
  private readonly segmentLength: number;

  constructor(
    private readonly backend: SegmentBackend,
    private readonly options: SegmentExecutorOptions = {},
  ) {
    super(options.requestConcurrency);
    this.segmentLength = options.segmentLength ?? 1500;
    if (!Number.isSafeInteger(this.segmentLength) || this.segmentLength < 1) {
      throw new RangeError('segmentLength must be a positive integer');
    }
  }

  estimate(text: TranslationText): number {
    return Math.max(1, segmentLines(text.lines, this.segmentLength, 30).length);
  }

  translate(
    text: TranslationText,
    execution: TranslationExecution,
  ): Promise<readonly string[]> {
    const { backend } = this;
    return this.run(execution, (controller, update) => {
      const { signal } = controller;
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
            log: backend.log,
            getCacheKey: backend.getCacheKey?.bind(backend),
            translate: (request) =>
              this.request(
                () => backend.translate(request),
                signal,
                work[index],
                (error) => {
                  if (!(error instanceof TranslationRejected)) fail(error);
                },
              ),
            fallback: backend.fallback
              ? (request) =>
                  this.request(
                    () => backend.fallback!(request),
                    signal,
                    work[index],
                    fail,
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
      return Promise.all(tasks).then((results) => results.flat());
    });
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
