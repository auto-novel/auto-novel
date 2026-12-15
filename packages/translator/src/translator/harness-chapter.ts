/**
 * GPT 整章策略：在一个执行槽位中按批串行请求，适合需要完整上下文的预设。
 *
 * 为了保证模型输出能和原文逐段对齐，每段原文都会带一个稳定编号
 * （p0000、p0001…）。模型每次只翻译当前批次，但仍能看到整章原文、
 * 术语表和已经翻好的部分，从而保持称谓、语气和上下文一致。
 */
import type { Glossary, Logger } from '../types';
import { isContentRejection, TranslationRejected } from '@/errors';
import { mergeTranslatedLines, splitPassthroughLines } from '@/lines';
import { createPiAiCompletion } from './llm-client';
import type { HarnessPreset } from './harness-presets';
import {
  outputInstructions,
  parseBatchOutput,
  type HarnessParagraph,
} from './harness-output';

/** 一批原文在整章中的位置；index 为从 0 开始的批序号。 */
export interface HarnessBatch {
  index: number;
  start: number;
  end: number;
}

export interface HarnessInput {
  source: string[];
  glossary: Glossary;
  preset: HarnessPreset;
  apiKey: string;
  signal?: AbortSignal;
  onLog?: Logger;
  onBatchStart?: (batch: HarnessBatch) => void;
  /** 完成事件携带与 source[start, end) 逐段对齐的译文。 */
  onBatchComplete?: (batch: HarnessBatch, translatedLines: string[]) => void;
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

/** 按原文行号编号，至少四位；空行和图片行保留原位置。 */
const paragraphId = (index: number) => `p${String(index).padStart(4, '0')}`;

const planBatches = (total: number): HarnessBatch[] => {
  const batches: HarnessBatch[] = [];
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

/** 全章上下文、已译内容和当前批次都不发送图片或空行。 */
const toParagraphs = (lines: string[], start = 0) => {
  const { indexes, content } = splitPassthroughLines(lines);
  const paragraphs = content.map((text, i) => ({
    id: paragraphId(start + indexes[i]),
    text,
  }));
  return { indexes, paragraphs };
};

const numberedLines = (paragraphs: HarnessParagraph[]) =>
  paragraphs.map(({ id, text }) => `${id}#${text}`).join('\n');

export async function translateChapter({
  source,
  glossary,
  preset,
  apiKey,
  signal,
  onLog,
  onBatchStart,
  onBatchComplete,
}: HarnessInput): Promise<string[]> {
  const translated: string[] = [];
  // 每次请求都会重复带上整章原文和术语表：模型看到当前批次之外的内容后，
  // 更容易保持人物称谓、语气和专有名词的一致。这部分只作为输入，不产生译文输出。
  const prefix = [
    `<chapter_source>\n${numberedLines(toParagraphs(source).paragraphs)}\n</chapter_source>`,
    `<glossary>\n${Object.entries(glossary)
      .map(([jp, zh]) => `${jp} => ${zh}`)
      .join('\n')}\n</glossary>`,
  ].join('\n\n');

  const batches = planBatches(source.length);

  const translateBatch = async (
    batch: HarnessBatch,
    previous: string[],
  ): Promise<string[]> => {
    const lines = source.slice(batch.start, batch.end);
    const { indexes, paragraphs } = toParagraphs(lines, batch.start);
    const count = paragraphs.length;
    if (count === 0) return lines;
    let retryPrompt = '';
    let hadRequestFailure = false;
    for (let attempt = 0; attempt <= MAX_BATCH_RETRY_COUNT; attempt++) {
      signal?.throwIfAborted();
      // 请求结构：system 放翻译规则和输出格式；user 按
      // 「整章原文 → 已译内容 → 当前批次」摆放，最后明确要求返回本批译文。
      // 把 current_batch 放在最后，模型更容易把注意力落在真正要翻译的段落上。
      try {
        const response = await createPiAiCompletion({
          protocol: preset.protocol,
          endpoint: preset.endpoint,
          model: preset.model,
          key: apiKey,
          signal,
          messages: [
            {
              role: 'system',
              content: `${preset.rules}\n全章原文和已译部分供理解上下文，只翻译 current_batch。
${outputInstructions[preset.outputFormat]}
每段对应一行非空译文，不要合并或拆分段落。`,
            },
            {
              role: 'user',
              content: [
                prefix,
                `<translated_so_far>\n${numberedLines(toParagraphs(previous).paragraphs)}\n</translated_so_far>`,
                `<current_batch>\n${numberedLines(paragraphs)}\n</current_batch>`,
                `请返回本批 ${count} 段的译文。`,
                retryPrompt,
              ]
                .filter(Boolean)
                .join('\n\n'),
            },
          ],
          requestParams: preset.requestParams,
        });
        signal?.throwIfAborted();
        const translations = parseBatchOutput(
          response.text,
          preset.outputFormat,
          paragraphs,
        );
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
          `批次 ${batch.index + 1}，${paragraphs[0].id}-${paragraphs[count - 1].id} 重试 ${attempt + 1}/${MAX_BATCH_RETRY_COUNT}：${error.message}`,
        );
        if (!contentFailure) {
          await waitForRetry(attempt, signal);
          continue;
        }
        retryPrompt = `上次翻译失败：${error.message}。请按规定格式重新返回当前批次完整的 ${count} 段译文，不要只补漏段。`;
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
