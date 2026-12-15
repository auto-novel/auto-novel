import { isContentRejection, TranslationRejected } from '@/errors';
import { validateTranslationLines } from '@/lines';
import type { SegmentTranslateRequest, SegmentBackend } from './types';

/** 每个分段的最大尝试次数。 */
export const TRANSLATION_RETRIES = 3;

export type RunRequest = (
  invoke: () => Promise<readonly string[]>,
  phase: 'translate' | 'fallback',
) => Promise<readonly string[]>;

/**
 * 单次请求 → 结构校验 → 重试。
 * 只有内容形状问题（行数/退化）反复出现时才调用 `fallback`；
 * 传输错误与致命错误在重试耗尽后直接抛出。
 */
export async function attemptTranslation(
  backend: SegmentBackend,
  request: Omit<SegmentTranslateRequest, 'attempt'>,
  runRequest: RunRequest = (invoke) => invoke(),
): Promise<readonly string[]> {
  const log = backend.log ?? (() => {});
  let contentFailures = 0;
  let lastError: unknown;

  for (let attempt = 0; attempt < TRANSLATION_RETRIES; attempt++) {
    request.signal?.throwIfAborted();
    let translated: readonly string[];
    try {
      translated = await runRequest(
        () => backend.translate({ ...request, attempt }),
        'translate',
      );
    } catch (error) {
      // 非软失败（取消、鉴权、参数错误等）不重试，直接交给调用方。
      if (!(error instanceof TranslationRejected)) throw error;
      if (isContentRejection(error)) contentFailures++;
      lastError = error;
      log(`第${attempt + 1}次　失败：${error.message}`);
      continue;
    }

    log(
      `第${attempt + 1}次　原文/输出：${request.lines.length}/${translated.length}行`,
    );
    try {
      validateTranslationLines(request.lines, translated);
      return translated;
    } catch (error) {
      contentFailures++;
      lastError = error;
      log(`输出错误：${error instanceof Error ? error.message : error}`);
    }
  }

  if (contentFailures === TRANSLATION_RETRIES && backend.fallback) {
    log('改用降级策略');
    const translated = await runRequest(
      () => backend.fallback!({ ...request, attempt: 0 }),
      'fallback',
    );
    validateTranslationLines(request.lines, translated);
    return translated;
  }

  const reason =
    lastError instanceof Error ? lastError.message : String(lastError);
  log(`翻译失败：${reason}`);
  throw Object.assign(
    new Error(`翻译失败：重试次数过多；最后错误：${reason}`),
    {
      cause: lastError,
    },
  );
}
