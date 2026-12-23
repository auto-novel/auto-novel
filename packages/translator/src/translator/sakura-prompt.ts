import type { PromptBuilder, PromptContext } from '@/types';

import type { SakuraVersion } from './sakura';

export type ModelMeta = Readonly<Record<string, number>>;

/**
 * 同时用于审批和公示；记录及嵌套元数据均不允许外部修改。
 * size 为 GGUF 张量总字节数，非文件大小。
 */
export const allowModels: Readonly<
  Record<string, { readonly repo: string; readonly meta: ModelMeta }>
> = Object.freeze({
  'sakura-14b-qwen2.5-v1.0-iq4xs': {
    repo: 'SakuraLLM/Sakura-14B-Qwen2.5-v1.0-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 152064,
      n_ctx_train: 131072,
      n_embd: 5120,
      n_params: 14770033664,
      size: 8180228096,
    },
  },
  'sakura-14b-qwen2.5-v1.0-q4km': {
    repo: 'SakuraLLM/Sakura-14B-Qwen2.5-v1.0-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 152064,
      n_ctx_train: 131072,
      n_embd: 5120,
      n_params: 14770033664,
      size: 8982142976,
    },
  },
  'sakura-14b-qwen2.5-v1.0-q6k': {
    repo: 'SakuraLLM/Sakura-14B-Qwen2.5-v1.0-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 152064,
      n_ctx_train: 131072,
      n_embd: 5120,
      n_params: 14770033664,
      size: 12118716416,
    },
  },
  'sakura-14b-qwen3-v2.0beta1-iq4xs': {
    repo: 'SakuraLLM/Sakura-14B-Qwen3-v2.0beta1-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 151936,
      n_ctx_train: 32768,
      n_embd: 5120,
      n_params: 14768307200,
      size: 8174402560,
    },
  },
  'sakura-14b-qwen3-v2.0beta1-q4km': {
    repo: 'SakuraLLM/Sakura-14B-Qwen3-v2.0beta1-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 151936,
      n_ctx_train: 32768,
      n_embd: 5120,
      n_params: 14768307200,
      size: 8995793920,
    },
  },
  'sakura-14b-qwen3-v2.0beta1-q6k': {
    repo: 'SakuraLLM/Sakura-14B-Qwen3-v2.0beta1-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 151936,
      n_ctx_train: 32768,
      n_embd: 5120,
      n_params: 14768307200,
      size: 12115978240,
    },
  },
  'sakura-14b-qwen2beta-v0.9.2-iq4xs': {
    repo: 'SakuraLLM/Sakura-14B-Qwen2beta-v0.9.2-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 152064,
      n_ctx_train: 32768,
      n_embd: 5120,
      n_params: 14167290880,
      size: 7908392960,
    },
  },
  'sakura-32b-qwen2beta-v0.9-iq4xs': {
    repo: 'SakuraLLM/Sakura-32B-Qwen2beta-v0.9-GGUF',
    meta: {
      vocab_type: 2,
      n_vocab: 152064,
      n_ctx_train: 32768,
      n_embd: 5120,
      n_params: 32512218112,
      size: 17728790528,
    },
  },
});
for (const model of Object.values(allowModels)) {
  Object.freeze(model.meta);
  Object.freeze(model);
}

export const cleanSakuraOutput = (text: string): string =>
  text.replaceAll('<|im_end|>', '').replace(/\r\n?/g, '\n');

export const createSakuraPromptBuilder = (
  version: SakuraVersion,
): PromptBuilder => {
  const build = (lines: readonly string[], context?: PromptContext) => {
    const glossary = context?.glossary ?? {};
    const messages: Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }> = [];

    // Normalize full-width digits to half-width
    const normalizedLines = lines.map((line) =>
      line.replace(/[\uff10-\uff19]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
      ),
    );
    const text = normalizedLines.join('\n');
    const prevText = context?.previousSource ?? '';

    if (version === '1.0' || version === '2.0') {
      // v2.0 官方模板不含 system；前文要求原文和译文配对，当前仅有原文。
      // https://huggingface.co/SakuraLLM/Sakura-14B-Qwen3-v2.0beta1-GGUF
      if (version === '1.0') {
        messages.push({
          role: 'system',
          content:
            '你是一个轻小说翻译模型，可以流畅通顺地以日本轻小说的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，不擅自添加原文中没有的代词。',
        });
        if (prevText) {
          messages.push({ role: 'user', content: prevText });
        }
      }
      if (Object.keys(glossary).length === 0) {
        messages.push({
          role: 'user',
          content: `将下面的日文文本翻译成中文：${text}`,
        });
      } else {
        const glossaryHint = Object.keys(glossary)
          .sort()
          .map((jp) => `${jp}->${glossary[jp]}`)
          .join('\n');
        messages.push({
          role: 'user',
          content: `根据以下术语表（可以为空）：\n${glossaryHint}\n将下面的日文文本根据对应关系和备注翻译成中文：${text}`,
        });
      }
    } else if (version === '0.10') {
      messages.push({
        role: 'system',
        content:
          '你是一个轻小说翻译模型，可以流畅通顺地使用给定的术语表以日本轻小说的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，注意不要混淆使役态和被动态的主语和宾语，不要擅自添加原文中没有的代词，也不要擅自增加或减少换行。',
      });
      if (prevText) {
        messages.push({ role: 'user', content: prevText });
      }
      const glossaryHint = Object.keys(glossary)
        .sort()
        .map((jp) => `${jp}->${glossary[jp]}`)
        .join('\n');
      messages.push({
        role: 'user',
        content: `根据以下术语表（可以为空）：\n${glossaryHint}\n\n将下面的日文文本根据上述术语表的对应关系和备注翻译成中文：${text}`,
      });
    } else {
      // v0.8 / v0.9
      messages.push({
        role: 'system',
        content:
          '你是一个轻小说翻译模型，可以流畅通顺地以日本轻小说的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，不擅自添加原文中没有的代词。',
      });
      if (prevText) {
        messages.push({ role: 'user', content: prevText });
      }
      // 对于术语表直接替换
      let replacedText = text;
      for (const wordJp of Object.keys(glossary).sort(
        (a, b) => b.length - a.length,
      )) {
        replacedText = replacedText.replaceAll(wordJp, glossary[wordJp]);
      }
      messages.push({
        role: 'user',
        content: `将下面的日文文本翻译成中文：${replacedText}`,
      });
    }

    return messages;
  };

  const parseAnswer = (
    answer: string,
    _originalLines: readonly string[],
  ): string[] => {
    const splitText = cleanSakuraOutput(answer).split('\n');
    return splitText;
  };

  return { build, parseAnswer };
};
