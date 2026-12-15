import { describe, expect, it } from 'vite-plus/test';

import {
  DEFAULT_FIELD_VALUE,
  resolveOpenAiProfile,
  openAiProfiles,
} from '../../src/translator/llm-segment-profiles';

describe('模型配置预设', () => {
  it.each(openAiProfiles)('$id 选择服务端默认值时不发送参数', ({ id }) => {
    expect(
      resolveOpenAiProfile({
        id,
        values: { reasoning_effort: DEFAULT_FIELD_VALUE },
      }).requestParams,
    ).toEqual({});
  });

  it.each([
    ['openai', 'high', 'openai-completions', { reasoning_effort: 'high' }],
    [
      'openai-responses',
      'high',
      'openai-responses',
      { reasoning: { effort: 'high' } },
    ],
    [
      'anthropic',
      'high',
      'anthropic-messages',
      { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } },
    ],
    [
      'deepseek',
      'none',
      'openai-completions',
      { thinking: { type: 'disabled' } },
    ],
    [
      'deepseek',
      'low',
      'openai-completions',
      { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
    ],
    ['gemini', 'high', 'openai-completions', { reasoning_effort: 'high' }],
  ])('%s 将 %s 映射到对应协议参数', (id, effort, protocol, requestParams) => {
    expect(
      resolveOpenAiProfile({ id, values: { reasoning_effort: effort } }),
    ).toEqual({
      protocol,
      requestParams,
      reasoningEffort: effort,
    });
  });
});
