import {
  createTranslator,
  type Logger,
  type TranslatorConfig,
} from '@auto-novel/translator';
import type { TranslationCache } from '@auto-novel/translator/advanced';

type SakuraConfig = Omit<Extract<TranslatorConfig, { kind: 'sakura' }>, 'kind'>;

/** 工具页与单任务翻译入口使用的配置。 */
export type SingleTaskTranslatorConfig =
  | { id: 'youdao' }
  | ({ id: 'sakura'; segLength?: number } & SakuraConfig);

export function getSakuraSegmentLength(
  config: Extract<SingleTaskTranslatorConfig, { id: 'sakura' }>,
): number {
  return config.segLength ?? config.segmentLength ?? 500;
}

export async function createSingleTaskTranslator(
  config: SingleTaskTranslatorConfig,
  log?: Logger,
  cache?: TranslationCache,
) {
  // 有道沿用插件客户端；按需加载，避免其他入口提前初始化浏览器依赖。
  return config.id === 'youdao'
    ? (await import('@/external/youdao')).createYoudaoTranslator(log)
    : createTranslator({
        ...config,
        kind: 'sakura',
        segmentLength: getSakuraSegmentLength(config),
        cache: cache ?? config.cache,
        log: log ?? config.log,
      });
}

/** 工具页纯文本翻译：不上传、不缓存，失败分段不能当作成功结果返回。 */
export async function translateLines(
  lines: readonly string[],
  config: SingleTaskTranslatorConfig,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  if (lines.length === 0) return [];
  const translator = await createSingleTaskTranslator(config);
  signal?.throwIfAborted();
  const result = await translator.translate(
    { lines },
    { signal: signal ?? new AbortController().signal, onProgress: () => {} },
  );
  signal?.throwIfAborted();
  return [...result];
}
