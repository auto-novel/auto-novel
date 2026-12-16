import type { Glossary } from './Glossary';
import type { TranslatorConfig } from '@auto-novel/translator';
import {
  type LlmProfileId,
  type ReasoningEffort,
  type ChapterPresetId,
  findChapterPresetGroup,
  getChapterModelPreset,
} from '@auto-novel/translator/metadata';

export type TranslatorId = 'sakura' | 'youdao' | 'gpt';

/** 当前工作区支持的翻译器；有道仍使用独立入口。 */
export type WorkspaceTranslatorId = Exclude<TranslatorId, 'youdao'>;

export interface GptWorker {
  id: string;
  endpoint: string;
  model: string;
  key: string;
  concurrency?: number;
}

export interface GptPipelineWorker extends GptWorker {
  concurrency: number;
  profile?: LlmProfileId;
  reasoningEffort?: ReasoningEffort;
  preset?: TranslatorPresetId;
}

export type TranslatorPresetId = 'general' | ChapterPresetId;

/** 只在读取旧工作区时展开 profile.values，具体强度由翻译器校验。 */
export function migrateGptProfile(worker: GptPipelineWorker) {
  const legacy: unknown = worker.profile;
  if (!legacy || typeof legacy !== 'object' || !('id' in legacy)) return;
  const { id, values } = legacy as {
    id: LlmProfileId;
    values?: { reasoning_effort?: ReasoningEffort | '__default__' | null };
  };
  const effort = values?.reasoning_effort;
  worker.profile = id;
  worker.reasoningEffort =
    effort === '__default__' ? undefined : (effort ?? undefined);
}

export interface SakuraWorker {
  id: string;
  endpoint: string;
  concurrency?: number;
  segLength?: number;
  prevSegLength?: number;
}

/** 将工作区配置转换为 package 配置，不负责创建或探测翻译器。 */
export function toTranslatorConfig(
  translatorId: WorkspaceTranslatorId,
  worker: GptPipelineWorker | SakuraWorker,
): TranslatorConfig {
  if (translatorId === 'sakura') {
    return {
      kind: 'sakura',
      endpoint: worker.endpoint,
      requestConcurrency: worker.concurrency ?? 1,
      segmentLength: 500,
      prevSegLength: 500,
    };
  }
  const gpt = worker as GptPipelineWorker;
  if (gpt.preset !== undefined && gpt.preset !== 'general') {
    const preset = findChapterPresetGroup(gpt.preset);
    if (!preset) throw new Error('翻译模式已失效，请重新选择翻译模式');
    return {
      kind: 'openai',
      strategy: 'chapter',
      preset: getChapterModelPreset(preset, gpt.model),
      key: gpt.key,
      requestConcurrency: gpt.concurrency ?? 1,
    };
  }
  return {
    kind: 'openai',
    endpoint: gpt.endpoint,
    key: gpt.key,
    model: gpt.model,
    profile: gpt.profile,
    reasoningEffort: gpt.reasoningEffort,
    requestConcurrency: worker.concurrency ?? 1,
    segmentLength: undefined,
  };
}

export interface TranslateJob {
  task: string;
  description: string;
  createAt: number;
  finishAt?: number;
}

export type TranslateJobRecord = TranslateJob & {
  progress?: {
    finished: number;
    error: number;
    total: number;
  };
};

export namespace TranslateJob {
  export const isFinished = (job: TranslateJobRecord) =>
    job.progress !== undefined && job.progress.finished >= job.progress.total;
}

export interface WebTranslateTask {
  titleJp: string;
  titleZh?: string;
  introductionJp: string;
  introductionZh?: string;
  glossaryUuid: string;
  glossary: Glossary;
  toc: {
    chapterId?: string;
    titleJp: string;
    titleZh?: string;
    glossaryUuid?: string;
  }[];
}

export interface WebChapterTranslateTask {
  paragraphJp: string[];
  oldParagraphZh?: string[];
  glossaryId: string;
  glossary: Glossary;
  oldGlossaryId?: string;
  oldGlossary: Glossary;
}

export interface WenkuTranslateTask {
  glossaryId: string;
  toc: {
    chapterId: string;
    glossaryId?: string;
  }[];
}

export interface WenkuChapterTranslateTask {
  paragraphJp: string[];
  oldParagraphZh?: string[];
  glossaryId: string;
  glossary: Glossary;
  oldGlossaryId?: string;
  oldGlossary: Glossary;
}
