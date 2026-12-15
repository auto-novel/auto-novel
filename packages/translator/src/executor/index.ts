import type { Translator } from '@/types';
import type { Executor, TranslatorLoad } from './base';

export type { TranslatorLoad } from './base';

// 仅包内关联内置翻译器与执行器，不属于自定义翻译器扩展协议。
export const translatorLoads = new WeakMap<Translator, TranslatorLoad>();

export function bindExecutor(
  translator: Translator,
  executor: Executor,
): Translator['translate'] {
  translatorLoads.set(translator, executor);
  return executor.translate.bind(executor);
}
