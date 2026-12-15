import type { Glossary } from '@/types';

export const filterGlossaryForLines = (
  glossary: Glossary,
  lines: readonly string[],
): Glossary => {
  const filtered: Record<string, string> = {};
  for (const word in glossary) {
    if (lines.some((line) => line.includes(word))) {
      filtered[word] = glossary[word];
    }
  }
  return filtered;
};

/** 从当前位置向前截取有界原文；不包含当前行，也不依赖任何译文。 */
export function getPreviousSource(
  lines: readonly string[],
  end: number,
  maxLength = 500,
): string {
  if (maxLength <= 0) return '';
  let source = '';
  for (let i = end - 1; i >= 0; i--) {
    source = lines[i] + (i < end - 1 ? '\n' : '') + source;
    if (source.length >= maxLength) {
      // 截断点可能落在代理对中间，跳过残留的低代理项。
      return source.slice(-maxLength).replace(/^[\uDC00-\uDFFF]/, '');
    }
  }
  return source;
}

/** 取消不是失败，重试逻辑一律直接放行。 */
export const isAbortError = (
  error: unknown,
): error is Error & { name: 'AbortError' } =>
  error instanceof Error && error.name === 'AbortError';

export function randomUUID(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
      '',
    );
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
