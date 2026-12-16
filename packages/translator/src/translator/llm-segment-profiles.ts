import type { PiAiProtocol } from './llm-client';

const openAiEfforts = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningEffort = (typeof openAiEfforts)[number];

export const llmProfiles = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai-completions',
    efforts: ['none', 'low', 'high', 'max'],
  },
  {
    id: 'openai',
    label: 'OpenAI Chat Completions',
    protocol: 'openai-completions',
    efforts: openAiEfforts,
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses',
    protocol: 'openai-responses',
    efforts: openAiEfforts,
  },
  {
    id: 'anthropic',
    label: 'Anthropic Messages',
    protocol: 'anthropic-messages',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'gemini',
    label: 'Gemini',
    protocol: 'openai-completions',
    efforts: ['low', 'medium', 'high'],
  },
] as const satisfies readonly {
  id: string;
  label: string;
  protocol: PiAiProtocol;
  efforts: readonly ReasoningEffort[];
}[];

export type LlmProfileId = (typeof llmProfiles)[number]['id'];

function buildRequestParams(
  profile: LlmProfileId,
  effort?: ReasoningEffort,
): Record<string, unknown> {
  if (effort === undefined) return {};
  switch (profile) {
    case 'deepseek':
      return effort === 'none'
        ? { thinking: { type: 'disabled' } }
        : { thinking: { type: 'enabled' }, reasoning_effort: effort };
    case 'openai-responses':
      return { reasoning: { effort } };
    case 'anthropic':
      return { thinking: { type: 'adaptive' }, output_config: { effort } };
    case 'openai':
    case 'gemini':
      return { reasoning_effort: effort };
  }
}

/** 持久化配置可能绕过类型检查，在构造翻译器时校验。 */
export function resolveLlmProfile(
  id: LlmProfileId = 'openai',
  effort?: ReasoningEffort,
) {
  const profile = llmProfiles.find((item) => item.id === id);
  if (!profile) throw new TypeError(`未知的模型配置：${String(id)}`);
  if (
    effort !== undefined &&
    !profile.efforts.some((item) => item === effort)
  ) {
    throw new TypeError(`模型配置 ${id} 不支持思考强度 ${String(effort)}`);
  }
  return {
    protocol: profile.protocol,
    requestParams: buildRequestParams(id, effort),
  };
}
