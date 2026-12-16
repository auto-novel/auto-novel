import type { Glossary, Logger } from '@/types';
import { isContentRejection, TranslationRejected } from '@/errors';
import { mergeTranslatedLines, splitPassthroughLines } from '@/lines';

/** 一批原文在整章中的位置；index 为从 0 开始的批序号。 */
export interface ChapterBatch {
  index: number;
  start: number;
  end: number;
}

interface BatchRequest {
  /** 仅含正文，index 是从 0 开始的整章原文行号。 */
  lines: { index: number; text: string }[];
  /** 当前批次之前的全部译文，按原文位置保留空行和图片行。 */
  previous: readonly string[];
  /** 上次内容校验失败的原因，仅用于当前批次的纠错重试。 */
  correction?: string;
  signal?: AbortSignal;
}

/**
 * 每章独立初始化上下文，所有批次和重试复用同一个翻译函数。
 * 返回值须与请求的 lines 按顺序一一对应，每项为非空单行译文。
 * 可重试或需拆批的失败（包括译文校验失败）应抛出 TranslationRejected，
 * 其他异常将直接终止翻译。
 */
export type ChapterBackend = (
  source: readonly string[],
  glossary: Glossary,
) => (request: BatchRequest) => Promise<string[]>;

export interface ChapterInput {
  backend: ChapterBackend;
  source: string[];
  glossary: Glossary;
  signal?: AbortSignal;
  onLog?: Logger;
  onBatchStart?: (batch: ChapterBatch) => void;
  /** 完成事件携带与 source[start, end) 逐段对齐的译文。 */
  onBatchComplete?: (batch: ChapterBatch, translatedLines: string[]) => void;
}

/**
 * 单个批次包含的原文段数。批次太大容易超出模型上下文，太小则会丢失
 * 段落之间的语境，还会增加请求次数。
 */
const DEFAULT_BATCH_SIZE = 20;
const MAX_BATCH_RETRY_COUNT = 3;

function waitForRetry(attempt: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      },
      1000 * 2 ** attempt,
    );
    signal?.addEventListener('abort', abort, { once: true });
  });
}

const planBatches = (total: number): ChapterBatch[] => {
  const batches: ChapterBatch[] = [];
  for (
    let start = 0, index = 0;
    start < total;
    start += DEFAULT_BATCH_SIZE, index++
  ) {
    batches.push({
      index,
      start,
      end: Math.min(start + DEFAULT_BATCH_SIZE, total),
    });
  }
  return batches;
};

export async function translateChapter({
  source,
  glossary,
  backend,
  signal,
  onLog,
  onBatchStart,
  onBatchComplete,
}: ChapterInput): Promise<string[]> {
  const translated: string[] = [];
  const request = backend(source, glossary);
  const batches = planBatches(source.length);

  const translateBatch = async (
    batch: ChapterBatch,
    previous: string[],
  ): Promise<string[]> => {
    const lines = source.slice(batch.start, batch.end);
    const { indexes, content } = splitPassthroughLines(lines);
    const count = content.length;
    if (count === 0) return lines;
    const current = content.map((text, i) => ({
      index: batch.start + indexes[i],
      text,
    }));
    let correction: string | undefined;
    let hadRequestFailure = false;
    for (let attempt = 0; attempt <= MAX_BATCH_RETRY_COUNT; attempt++) {
      signal?.throwIfAborted();
      try {
        const translations = await request({
          lines: current,
          previous,
          correction,
          signal,
        });
        signal?.throwIfAborted();
        return mergeTranslatedLines(lines, indexes, translations);
      } catch (error) {
        signal?.throwIfAborted();
        // 由客户端区分传输软失败和鉴权、参数等致命错误；未知异常不重试。
        if (!(error instanceof TranslationRejected)) throw error;
        const contentFailure = isContentRejection(error);
        if (!contentFailure) hadRequestFailure = true;
        // 输出截断无需重复同样的请求，直接尝试缩小批次。
        if (attempt === MAX_BATCH_RETRY_COUNT || error.kind === 'degraded') {
          // 与分段策略一致：只有全部尝试都因内容失败才允许降级。
          if (hadRequestFailure || count === 1) throw error;
          break;
        }
        onLog?.(
          `批次 ${batch.index + 1}，第 ${current[0].index + 1}-${current[count - 1].index + 1} 行重试 ${attempt + 1}/${MAX_BATCH_RETRY_COUNT}：${error.message}`,
        );
        if (!contentFailure) {
          await waitForRetry(attempt, signal);
          continue;
        }
        correction = error.message;
      }
    }

    onLog?.(`批次 ${batch.index + 1}，${count} 段修正失败，二分翻译`);
    // 按有效段落对半分，避免前后大量图片使某个子批次仍含全部正文。
    const mid = batch.start + indexes[Math.floor(count / 2)];
    const left = await translateBatch({ ...batch, end: mid }, previous);
    const right = await translateBatch({ ...batch, start: mid }, [
      ...previous,
      ...left,
    ]);
    return [...left, ...right];
  };

  // 顶层批次进度只在整批恢复成功后完成；
  for (const batch of batches) {
    signal?.throwIfAborted();
    onBatchStart?.(batch);
    onLog?.(`翻译批次 ${batch.index + 1}/${batches.length}`);
    const translatedLines = await translateBatch(batch, translated);
    translated.push(...translatedLines);
    onBatchComplete?.(batch, translatedLines);
  }
  return translated;
}
