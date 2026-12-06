import { describe, expect, it } from 'vite-plus/test';
import { createOpenAiPromptBuilder } from '../../src/translator/llm-prompt';
import { createSakuraPromptBuilder } from '../../src/translator/sakura-prompt';

describe('提示词响应解析', () => {
  it('OpenAI 按编号取回每一行内容', () => {
    expect(
      createOpenAiPromptBuilder().parseAnswer('#2:另一译文\n#1:译文', [
        '原文',
        '另一行',
      ]),
    ).toEqual(['译文', '另一译文']);
  });

  it('Sakura 清除结束标记并统一换行，批量解析保留行边界', () => {
    expect(
      createSakuraPromptBuilder('1.0').parseAnswer(
        '译文一\r\n译文二\r译文三<|im_end|>',
        [],
      ),
    ).toEqual(['译文一', '译文二', '译文三']);
  });
});
