import type { Logger, PromptBuilder, PromptContext, Translator } from '@/types';
import { bindExecutor } from '@/executor';
import type {
  SegmentTranslateRequest,
  SegmentBackend,
  SegmentExecutorOptions,
} from '@/executor/segment/types';
import { getPreviousSource, isAbortError, randomUUID } from '@/utils';

import { createPiAiCompletion, type LlmRequestConfig } from './llm-client';
import { TranslationRejected } from '@/errors';
import { createOpenAiPromptBuilder } from './llm-prompt';
import { createTranslationCacheKey } from './segment-cache';
import { createChapterBackend } from './llm-chapter-prompt';
import { SegmentExecutor } from '@/executor/segment/executor';
import { ChapterExecutor } from '@/executor/chapter/executor';
import type { ChapterPreset } from './llm-chapter-presets';

import {
  resolveLlmProfile,
  type LlmProfileId,
  type ReasoningEffort,
} from './llm-segment-profiles';

export type LlmSegmentConfig = SegmentExecutorOptions & {
  strategy?: 'segment';
  endpoint: string;
  key: string;
  model: string;
  /** 持久化数据未经类型校验，构造时统一校验一次。 */
  profile?: LlmProfileId;
  reasoningEffort?: ReasoningEffort;
  promptBuilder?: PromptBuilder;
  log?: Logger;
};

type LlmChapterConfig = {
  strategy: 'chapter';
  preset: ChapterPreset;
  key: string;
  requestConcurrency?: number;
  log?: Logger;
};

export type LlmTranslatorConfig = LlmSegmentConfig | LlmChapterConfig;

function createChapterExecutor({
  preset,
  key,
  requestConcurrency,
  log,
}: LlmChapterConfig) {
  return new ChapterExecutor({
    requestConcurrency,
    log,
    backend: createChapterBackend(preset, async (messages, signal) => {
      const { text } = await createPiAiCompletion({
        protocol: preset.protocol,
        endpoint: preset.endpoint,
        model: preset.model,
        requestParams: preset.requestParams,
        key,
        messages,
        signal,
      });
      return text;
    }),
  });
}

export class LlmTranslator implements Translator {
  readonly trusted = true;
  readonly translate: Translator['translate'];

  constructor(config: LlmTranslatorConfig) {
    const executor =
      config.strategy === 'chapter'
        ? createChapterExecutor(config)
        : new SegmentExecutor(
            new LlmSegmentBackend(config, this.trusted),
            config,
          );
    this.translate = bindExecutor(this, executor);
  }
}

export class LlmSegmentBackend implements SegmentBackend {
  private readonly request: LlmRequestConfig & { key: string };
  private readonly sessionId = randomUUID();
  private promptBuilder: PromptBuilder;
  readonly log: Logger;

  constructor(
    config: LlmSegmentConfig,
    private readonly trusted: boolean,
  ) {
    this.request = {
      endpoint: config.endpoint,
      key: config.key,
      model: config.model,
      ...resolveLlmProfile(config.profile, config.reasoningEffort),
    };
    this.promptBuilder = config.promptBuilder ?? createOpenAiPromptBuilder();
    this.log = config.log ?? (() => {});
    this.log(`请求思考强度：${config.reasoningEffort ?? '默认'}`);
  }

  getCacheKey({
    lines,
    context,
  }: Pick<SegmentTranslateRequest, 'lines' | 'context'>) {
    return createTranslationCacheKey(
      this.request.model,
      lines,
      this.promptBuilder,
      this.trusted,
      context,
    );
  }

  async translate({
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
    const messages = this.promptBuilder.build(lines, context);
    const completion = await createPiAiCompletion({
      ...this.request,
      messages,
      sessionId: this.sessionId,
      signal,
    });
    if (completion.reasoning) {
      this.log(`思考：${completion.reasoning}`);
    }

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
