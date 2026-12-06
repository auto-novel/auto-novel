import type { TranslationText, Translator } from './types';

/** 内置翻译器的请求负载；translate 必须在首次 await/外部回调前同步登记工作量。 */
export interface TranslatorLoad {
  /** 执行器强制执行的请求并发上限。 */
  readonly concurrency: number;
  /** 已接收但尚未完成的请求等价工作量，包含在途请求。 */
  readonly pending: number;
  /** 同步、无副作用的正整数估算。 */
  estimate(text: TranslationText): number;
  subscribe(listener: () => void): () => void;
}

// 仅包内关联内置翻译器与执行器，不属于自定义翻译器扩展协议。
export const translatorLoads = new WeakMap<Translator, TranslatorLoad>();
