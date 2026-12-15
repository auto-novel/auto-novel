export type Glossary = Readonly<Record<string, string>>;

export interface PromptContext {
  readonly glossary?: Glossary;

  /** 当前分段之前的原文，仅供理解上下文，不属于待翻译内容。 */
  readonly previousSource?: string;
}

export interface TranslationHistory {
  readonly lines: readonly string[];
  readonly translatedLines: readonly string[];
  readonly glossary: Glossary;
}

export interface PromptMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PromptBuilder {
  build: (lines: readonly string[], context?: PromptContext) => PromptMessage[];
  parseAnswer: (answer: string, originalLines: readonly string[]) => string[];
}

/** 键由翻译器生成，缓存只负责存储；命中译文只读借用，不会被原位修改。 */
export interface TranslationCache {
  get: (key: string) => Promise<readonly string[] | undefined>;
  set: (key: string, translatedLines: readonly string[]) => Promise<void>;
}

export type Logger = (message: string, detail?: readonly string[]) => void;

/** 一项完整翻译任务的文本；输入只读借用，不应原位修改。 */
export interface TranslationText {
  /** 原文行；行内不应包含换行。 */
  readonly lines: readonly string[];
  readonly glossary?: Glossary;
  readonly history?: TranslationHistory;
}

/** 增量预览，范围为原文行的 [start, end)；完成事件可乱序，不代表整章已成功结算。 */
export type TranslationUpdate = {
  readonly start: number;
  readonly end: number;
} & (
  | { readonly status: 'completed'; readonly lines: readonly string[] }
  | { readonly status: 'failed'; readonly error: unknown }
);

export interface TranslationExecution {
  readonly signal: AbortSignal;
  /** 百分比 0–100；无法细报的实现可以只报告开始和完成。 */
  readonly onProgress: (percent: number) => void;
  /** 可选的增量预览；失败仅报告重试/降级后的最终错误，取消不算失败。 */
  readonly onUpdate?: (update: TranslationUpdate) => void;
}

/** 自定义翻译器按整篇串行调度，无需提供分段或负载信息。 */
export interface Translator {
  readonly trusted: boolean;
  readonly untrustedReason?: string;
  translate: (
    text: TranslationText,
    execution: TranslationExecution,
  ) => Promise<readonly string[]>;
}

/** 调度器的投递单元；仅重排尚未领取的整篇，不抢占执行中的任务。 */
export interface TranslationTask extends TranslationText {
  /** 每次领取时同步读取；越小越优先，同值按投递顺序。缺省、NaN 或回调抛错按 0；回调须无副作用。 */
  readonly getPriority?: () => number;
  /** 只交给可信翻译器；缺省不限制，无匹配者时等待，可取消。 */
  readonly trustedOnly?: boolean;
  /** 单调递增的百分比；成功补齐 100，取消和失败后不再通知。 */
  readonly onProgress?: (percent: number) => void;
  /** 可选的增量预览；取消或结算后不再通知，回调异常不影响翻译。 */
  readonly onUpdate?: (update: TranslationUpdate) => void;
}
