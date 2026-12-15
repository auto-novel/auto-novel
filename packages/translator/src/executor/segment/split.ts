import type { Glossary, TranslationHistory } from '@/types';
import type { LineRange, Segment } from './types';
import { filterGlossaryForLines, getPreviousSource } from '@/utils';

/** 按字符数和行数切分；超长单行独立成段。 */
export function segmentLines(
  lines: readonly string[],
  maxLength = 32768,
  maxLines = 32768,
): LineRange[] {
  const ranges: LineRange[] = [];
  let segStart = 0;
  let segChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const isLastLine = i === lines.length - 1;
    const lineLen = lines[i].length + (isLastLine ? 0 : 1);
    const isCharLimitReached = segChars + lineLen > maxLength;
    const isLineLimitReached = i - segStart >= maxLines;

    if ((isCharLimitReached || isLineLimitReached) && i > segStart) {
      ranges.push({ start: segStart, end: i });
      segStart = i;
      segChars = 0;
    }
    segChars += lineLen;
  }
  if (segStart < lines.length) {
    ranges.push({ start: segStart, end: lines.length });
  }
  return ranges;
}

const areLinesEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, index) => line === b[index]);

const areGlossariesEqual = (a: Glossary, b: Glossary): boolean => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key],
    )
  );
};

/** 按原文顺序组装分段，并提供原文、前文和术语表均未变化的历史译文。 */
export function assembleSegments(
  lines: readonly string[],
  ranges: readonly LineRange[],
  glossary: Glossary,
  history?: TranslationHistory,
): Segment[] {
  return ranges.map((range) => {
    const { start, end } = range;

    const segLines = lines.slice(start, end);
    const previousSource = getPreviousSource(lines, start);
    const segGlossary = filterGlossaryForLines(glossary, segLines);

    let reusableLines: readonly string[] | undefined;
    if (history) {
      const oldSegLines = history.lines.slice(start, end);
      const oldSegGlossary = filterGlossaryForLines(history.glossary, segLines);

      if (
        areLinesEqual(segLines, oldSegLines) &&
        previousSource === getPreviousSource(history.lines, start) &&
        areGlossariesEqual(segGlossary, oldSegGlossary)
      ) {
        reusableLines = history.translatedLines.slice(start, end);
      }
    }

    return {
      range,
      lines: segLines,
      context: { glossary: segGlossary, previousSource },
      reusableLines,
    };
  });
}
