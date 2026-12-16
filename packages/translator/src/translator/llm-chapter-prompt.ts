import type { ChapterBackend } from '@/executor/chapter/translate';
import { splitPassthroughLines } from '@/lines';
import type { PromptMessage } from '@/types';
import type { ChapterPreset } from './llm-chapter-presets';
import {
  outputInstructions,
  parseBatchOutput,
  type Paragraph,
} from './llm-chapter-output';

/** 按原文行号编号，跳过图片和空行时不重排。 */
const paragraphId = (index: number) => `p${String(index).padStart(4, '0')}`;

const numberedLines = (paragraphs: Paragraph[]) =>
  paragraphs.map(({ id, text }) => `${id}#${text}`).join('\n');

function numberedContext(lines: readonly string[]) {
  const { indexes, content } = splitPassthroughLines(lines);
  return numberedLines(
    content.map((text, i) => ({ id: paragraphId(indexes[i]), text })),
  );
}

export function createChapterBackend(
  { rules, outputFormat }: Pick<ChapterPreset, 'rules' | 'outputFormat'>,
  complete: (
    messages: PromptMessage[],
    signal?: AbortSignal,
  ) => Promise<string>,
): ChapterBackend {
  const system = `${rules}\n全章原文和已译部分供理解上下文，只翻译 current_batch。
${outputInstructions[outputFormat]}
每段对应一行非空译文，不要合并或拆分段落。`;

  return (source, glossary) => {
    const prefix = [
      `<chapter_source>\n${numberedContext(source)}\n</chapter_source>`,
      `<glossary>\n${Object.entries(glossary)
        .map(([jp, zh]) => `${jp} => ${zh}`)
        .join('\n')}\n</glossary>`,
    ].join('\n\n');

    return async ({ lines, previous, correction, signal }) => {
      const paragraphs = lines.map(({ index, text }) => ({
        id: paragraphId(index),
        text,
      }));
      const count = paragraphs.length;
      const user = [
        prefix,
        `<translated_so_far>\n${numberedContext(previous)}\n</translated_so_far>`,
        `<current_batch>\n${numberedLines(paragraphs)}\n</current_batch>`,
        `请返回本批 ${count} 段的译文。`,
        correction === undefined
          ? ''
          : `上次翻译失败：${correction}。请按规定格式重新返回当前批次完整的 ${count} 段译文，不要只补漏段。`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const response = await complete(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        signal,
      );
      signal?.throwIfAborted();
      return parseBatchOutput(response, outputFormat, paragraphs);
    };
  };
}
