import type {
  Logger,
  PromptBuilder,
  PromptContext,
  TranslationCache,
  Translator,
} from '@/types';
import { bindExecutor } from '@/executor';
import type {
  SegmentTranslateRequest,
  SegmentBackend,
  SegmentExecutorOptions,
} from '@/executor/segment/types';
import { getPreviousSource, isAbortError, randomUUID } from '@/utils';

import { createPiAiCompletion, type PiAiProtocol } from './llm-client';
import { TranslationRejected } from '@/errors';
import { createOpenAiPromptBuilder } from './llm-prompt';
import { createTranslationCacheKey } from './segment-cache';
import { createChapterBackend } from './llm-chapter-prompt';
import { SegmentExecutor } from '@/executor/segment/executor';
import { ChapterExecutor } from '@/executor/chapter/executor';
import type { ChapterPreset } from './llm-chapter-presets';

import {
  resolveOpenAiProfile,
  type OpenAiProfileSelection,
} from './llm-segment-profiles';

export type OpenAiSegmentConfig = SegmentExecutorOptions & {
  strategy?: 'segment';
  endpoint: string;
  key: string;
  model: string;
  /** 持久化数据未经类型校验，构造时统一校验一次。 */
  profile?: OpenAiProfileSelection;
  promptBuilder?: PromptBuilder;
  log?: Logger;
};

type OpenAiChapterConfig = {
  strategy: 'chapter';
  preset: ChapterPreset;
  key: string;
  requestConcurrency?: number;
  log?: Logger;
  cache?: TranslationCache;
};

export type OpenAiTranslatorConfig = OpenAiSegmentConfig | OpenAiChapterConfig;

function createChapterExecutor({
  preset,
  key,
  requestConcurrency,
  log,
}: OpenAiChapterConfig) {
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

export class OpenAiTranslator implements Translator {
  readonly trusted = true;
  readonly translate: Translator['translate'];

  constructor(config: OpenAiTranslatorConfig) {
    const executor =
      config.strategy === 'chapter'
        ? createChapterExecutor(config)
        : new SegmentExecutor(
            new OpenAiSegmentBackend(config, this.trusted),
            config,
          );
    this.translate = bindExecutor(this, executor);
  }
}

export class OpenAiSegmentBackend implements SegmentBackend {
  private endpoint: string;
  private key: string;
  private protocol: PiAiProtocol;
  private model: string;
  private profileParams: Record<string, unknown>;
  private reasoningEffort: string;
  private readonly sessionId = randomUUID();
  private promptBuilder: PromptBuilder;
  readonly log: Logger;

  constructor(
    config: OpenAiSegmentConfig,
    private readonly trusted: boolean,
  ) {
    this.endpoint = config.endpoint;
    this.key = config.key;
    const profile = resolveOpenAiProfile(config.profile);
    this.protocol = profile.protocol;
    this.model = config.model;
    this.profileParams = profile.requestParams;
    this.reasoningEffort = profile.reasoningEffort;
    this.promptBuilder = config.promptBuilder ?? createOpenAiPromptBuilder();
    this.log = config.log ?? (() => {});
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
      protocol: this.protocol,
      endpoint: this.endpoint,
      key: this.key,
      model: this.model,
      messages,
      requestParams: this.profileParams,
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
