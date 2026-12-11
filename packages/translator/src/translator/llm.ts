import type {
  Logger,
  PromptBuilder,
  PromptContext,
  TranslationText,
  TranslationExecution,
  Translator,
} from '@/types';
import { translatorLoads } from '@/scheduling';
import type {
  SegmentTranslateRequest,
  SegmentBackend,
  SegmentExecutorOptions,
} from '@/segment/types';
import { getPreviousSource, isAbortError, randomUUID } from '@/utils';

import {
  createPiAiCompletion,
  type PiAiCompletionResult,
  type PiAiProtocol,
} from './llm-client';
import { InFlightRequests } from './llm-requests';
import { TranslationRejected } from '@/errors';
import { createOpenAiPromptBuilder } from './llm-prompt';
import { createTranslationCacheKey } from '@/segment/cache';
import { SegmentExecutor } from '@/segment/executor';

import {
  resolveOpenAiProfile,
  type OpenAiProfileSelection,
} from './llm-profiles';

export type OpenAiTranslatorConfig = SegmentExecutorOptions & {
  endpoint: string;
  key: string;
  model: string;
  /** 持久化数据未经类型校验，构造时统一校验一次。 */
  profile?: OpenAiProfileSelection;
  promptBuilder?: PromptBuilder;
  log?: Logger;
};

export class OpenAiTranslator implements Translator {
  private readonly requests = new InFlightRequests<PiAiCompletionResult>();
  readonly trusted = true;
  private endpoint: string;
  private key: string;
  private protocol: PiAiProtocol;
  private model: string;
  private profileParams: Record<string, unknown>;
  private reasoningEffort: string;
  private readonly sessionId = randomUUID();
  private promptBuilder: PromptBuilder;
  readonly log: Logger;
  private readonly executor: SegmentExecutor;
  private readonly backend: SegmentBackend;

  constructor(config: OpenAiTranslatorConfig) {
    this.executor = new SegmentExecutor(config);
    translatorLoads.set(this, this.executor);
    this.endpoint = config.endpoint;
    this.key = config.key;
    const profile = resolveOpenAiProfile(config.profile);
    this.protocol = profile.protocol;
    this.model = config.model;
    this.profileParams = profile.requestParams;
    this.reasoningEffort = profile.reasoningEffort;
    this.promptBuilder = config.promptBuilder ?? createOpenAiPromptBuilder();
    this.log = config.log ?? (() => {});
    this.backend = {
      log: this.log,
      translate: (request) => this.translateSegment(request),
      fallback: (request) => this.fallback(request),
      getCacheKey: (input) => this.getCacheKey(input),
    };
    this.log(`请求思考强度：${this.reasoningEffort}`);
  }

  getCacheKey({
    lines,
    context,
  }: Pick<SegmentTranslateRequest, 'lines' | 'context'>) {
    return createTranslationCacheKey(
      this.model,
      lines,
      this.promptBuilder,
      this.trusted,
      context,
    );
  }

  translate(text: TranslationText, execution: TranslationExecution) {
    return this.executor.translate(this.backend, text, execution);
  }

  async translateSegment({
    lines,
    context,
    signal,
  }: SegmentTranslateRequest): Promise<string[]> {
    if (lines.length === 0) return [];

    const result = await this.translateLines(lines, context, signal);
    if (result.every((line) => line.trim().length === 0)) {
      throw new TranslationRejected('lines', '译文为空');
    }
    return result;
  }

  /** 输出形状反复失败时串行逐行翻译，避免降级请求突破外层并发限制。 */
  async fallback({
    lines,
    context,
    signal,
  }: SegmentTranslateRequest): Promise<string[]> {
    const sourceLines = context?.previousSource
      ? [context.previousSource, ...lines]
      : lines;
    const sourceOffset = sourceLines.length - lines.length;
    const translatedLines: string[] = [];
    for (let index = 0; index < lines.length; index++) {
      signal?.throwIfAborted();
      this.log(`逐行翻译第${index + 1}/${lines.length}行`);
      const result = await this.translateLines(
        [lines[index]],
        {
          ...context,
          previousSource: getPreviousSource(sourceLines, sourceOffset + index),
        },
        signal,
      );
      signal?.throwIfAborted();
      translatedLines.push(
        result.length === 1 && !/[\r\n]/.test(result[0])
          ? result[0]
          : lines[index],
      );
    }
    return translatedLines;
  }

  private async translateLines(
    lines: readonly string[],
    context?: PromptContext,
    signal?: AbortSignal,
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const messages = this.promptBuilder.build(lines, context);
    // 配置由翻译器实例隔离；按实际提示词与原文合并，解析仍由各调用方执行。
    const completion = await this.requests.run(
      JSON.stringify({ messages, lines }),
      async (signal) => {
        const completion = await createPiAiCompletion({
          protocol: this.protocol,
          endpoint: this.endpoint,
          key: this.key,
          model: this.model,
          messages,
          requestParams: this.profileParams,
          sessionId: this.sessionId,
          signal,
        });
        // 思考日志属于这次模型调用，不能按等待任务的数量重复输出。
        if (completion.reasoning) {
          this.log(`思考：${completion.reasoning}`);
        }
        return completion;
      },
      signal,
    );
    signal?.throwIfAborted();

    try {
      return this.promptBuilder.parseAnswer(completion.text, lines);
    } catch (error) {
      signal?.throwIfAborted();
      if (isAbortError(error)) throw error;
      throw new TranslationRejected(
        'lines',
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }
}
