import type { TranslationExecution, TranslationText } from '@/types';
import { Executor } from '../base';
import type { Segment, SegmentExecutorOptions, SegmentBackend } from './types';
import { attemptTranslation, type RunRequest } from './attempt';
import {
  mergeTranslatedLines,
  postprocessTranslationLines,
  splitPassthroughLines,
} from '@/lines';
import { assembleSegments, segmentLines } from './split';
import { TranslationRejected } from '@/errors';

interface SegmentResult {
  lines: string[];
  /** 仅新译文需要写回缓存。 */
  cacheKey?: string;
}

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
    return this.run(execution, ({ signal, abort, onProgress, onUpdate }) => {
      // 在任何 await 或用户回调前一次性登记整章，避免调度器低估大章负载。
      const jobs = assembleSegments(
        text.lines,
        segmentLines(text.lines, this.segmentLength, 30),
        text.glossary ?? {},
        text.history,
      ).map((segment) => ({ segment, work: this.track(signal) }));
      let completed = 0;
      onProgress(text.lines.length === 0 ? 100 : 0);
      signal.throwIfAborted();
      const tasks = jobs.map(async ({ segment, work }) => {
        const { range } = segment;
        const fail = (error: unknown) => {
          if (signal.aborted) return;
          onUpdate({ ...range, status: 'failed', error });
          abort(error);
        };
        const runRequest: RunRequest = (invoke, phase) =>
          this.request(invoke, signal, work, (error) => {
            // 致命错误须在释放槽位前取消兄弟分段，普通尝试的软失败仍可重试。
            if (phase === 'fallback' || !(error instanceof TranslationRejected))
              fail(error);
          });
        try {
          signal.throwIfAborted();
          const { lines, cacheKey } = await this.translateSegment(
            segment,
            signal,
            runRequest,
          );
          // 慢缓存写入不计入请求负载；失败或取消时由 track 回收工作量。
          work.finish();
          onUpdate({ ...range, status: 'completed', lines });
          // 预览回调可同步停止任务，此时不应再写缓存或上报进度。
          signal.throwIfAborted();
          if (cacheKey !== undefined) {
            await this.writeCache(cacheKey, lines, signal);
            signal.throwIfAborted();
          }
          completed += segment.lines.length;
          onProgress((completed / text.lines.length) * 100);
          return lines;
        } catch (error) {
          fail(error);
          throw error;
        }
      });
      return Promise.all(tasks).then((results) => results.flat());
    });
  }

  private async translateSegment(
    segment: Segment,
    signal: AbortSignal,
    runRequest: RunRequest,
  ): Promise<SegmentResult> {
    const reuse = (lines: readonly string[]) => {
      try {
        return postprocessTranslationLines(segment.lines, lines);
      } catch {
        return undefined;
      }
    };
    if (segment.reusableLines) {
      const lines = reuse(segment.reusableLines);
      if (lines) return { lines };
    }
    const { indexes, content } = splitPassthroughLines(segment.lines);
    if (content.length === 0) return { lines: [...segment.lines] };

    let cacheKey: string | undefined;
    const { cache } = this.options;
    if (cache) {
      try {
        cacheKey = this.backend.getCacheKey?.(segment);
        if (cacheKey !== undefined) {
          const cached = await cache.get(cacheKey);
          signal.throwIfAborted();
          const lines = cached && reuse(cached);
          if (lines) return { lines };
        }
      } catch (error) {
        signal.throwIfAborted();
        this.backend.log?.(`读取翻译缓存失败，已跳过：${String(error)}`);
      }
    }
    const translated = await attemptTranslation(
      this.backend,
      { lines: content, context: segment.context, signal },
      runRequest,
    );
    return {
      lines: mergeTranslatedLines(segment.lines, indexes, translated),
      cacheKey,
    };
  }

  private async writeCache(
    key: string,
    lines: readonly string[],
    signal: AbortSignal,
  ) {
    try {
      await this.options.cache?.set(key, lines);
    } catch (error) {
      signal.throwIfAborted();
      this.backend.log?.(`写入翻译缓存失败，已跳过：${String(error)}`);
    }
  }
}
