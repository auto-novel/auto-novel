import type { Logger, PromptContext, TranslationCache } from '@/types';

export interface Segment {
  readonly range: LineRange;
  readonly lines: readonly string[];
  readonly context?: PromptContext;
  /** 原文、前文和术语表一致时的历史译文；使用前仍须校验输出结构。 */
  readonly reusableLines?: readonly string[];
}

/** 行数范围（左闭右开）。 */
export interface LineRange {
  readonly start: number;
  readonly end: number;
}

/** 内置翻译器的一次分段请求，不参与任务调度。 */
export interface SegmentTranslateRequest {
  readonly lines: readonly string[];
  readonly context?: PromptContext;
  readonly signal?: AbortSignal;
  /** 从 0 开始的尝试序号；实现可据此调整请求参数。 */
  readonly attempt: number;
}

/** 内置翻译器的底层分段实现；重试和缓存由分段执行器处理。 */
export interface SegmentBackend {
  /** 供分段执行器记录重试与降级日志；缺省静默。 */
  readonly log?: Logger;

  /** 分段缓存键；包含模型、翻译器自身的上传可信状态与实际提示词，未知模型或未实现时不使用新版缓存。 */
  getCacheKey?(
    input: Pick<SegmentTranslateRequest, 'lines' | 'context'>,
  ): string | undefined;

  translate: (request: SegmentTranslateRequest) => Promise<readonly string[]>;

  /** 重试耗尽且失败属于内容形状问题时的降级策略。 */
  fallback?: (request: SegmentTranslateRequest) => Promise<readonly string[]>;
}

/** 仅内置分段翻译器使用；自定义翻译器无需采用这套执行策略。 */
export interface SegmentExecutorOptions {
  /** 分段目标字符数，缺省为 1500；超长单行独立成段。 */
  segmentLength?: number;
  /** 每个翻译器实例共享的后台请求并发上限，缺省为 1；缓存不占槽。 */
  requestConcurrency?: number;
  cache?: TranslationCache;
}
