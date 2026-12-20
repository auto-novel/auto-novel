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

  it('Sakura v2.0 使用无 system 的官方模板并省略未配对的前文', () => {
    expect(
      createSakuraPromptBuilder('2.0').build(['彼女は笑った。', '第１２章'], {
        previousSource: '翻訳対象に含めない前文。',
      }),
    ).toEqual([
      {
        role: 'user',
        content: '将下面的日文文本翻译成中文：彼女は笑った。\n第12章',
      },
    ]);
  });

  it('Sakura v2.0 保留官方术语表格式和原文行边界', () => {
    const builder = createSakuraPromptBuilder('2.0');
    expect(
      builder.build(['桜と葵。', '「また明日」'], {
        glossary: { 桜: '小樱', 葵: '小葵' },
        previousSource: '前文。',
      }),
    ).toEqual([
      {
        role: 'user',
        content:
          '根据以下术语表（可以为空）：\n桜->小樱\n葵->小葵\n将下面的日文文本根据对应关系和备注翻译成中文：桜と葵。\n「また明日」',
      },
    ]);
    expect(
      builder.parseAnswer('小樱和小葵。\r\n「明天见」<|im_end|>', []),
    ).toEqual(['小樱和小葵。', '「明天见」']);
  });

  it('Sakura v1.0 继续使用 system 和前文原文', () => {
    const messages = createSakuraPromptBuilder('1.0').build(['本文。'], {
      previousSource: '前文。',
    });
    expect(messages.map(({ role }) => role)).toEqual([
      'system',
      'user',
      'user',
    ]);
    expect(messages[1].content).toBe('前文。');
    expect(messages[2].content).toBe('将下面的日文文本翻译成中文：本文。');
  });
});
