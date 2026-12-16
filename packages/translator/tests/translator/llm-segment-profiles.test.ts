import { describe, expect, it } from 'vite-plus/test';

import {
  resolveLlmProfile,
  llmProfiles,
} from '../../src/translator/llm-segment-profiles';

describe('模型配置预设', () => {
  it.each(llmProfiles)('$id 选择服务端默认值时不发送参数', ({ id }) => {
    expect(resolveLlmProfile(id).requestParams).toEqual({});
  });

  it('拒绝未知协议和服务商不支持的思考强度', () => {
    // @ts-expect-error 模拟未经校验的持久化数据
    expect(() => resolveLlmProfile('invalid')).toThrow(TypeError);
    expect(() => resolveLlmProfile('gemini', 'max')).toThrow(TypeError);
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
  ] as const)(
    '%s 将 %s 映射到对应协议参数',
    (id, effort, protocol, requestParams) => {
      expect(resolveLlmProfile(id, effort)).toEqual({
        protocol,
        requestParams,
      });
    },
  );
});
