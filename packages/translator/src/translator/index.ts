import type { Translator } from '@/types';

import { LlmTranslator, type LlmTranslatorConfig } from './llm';
import { SakuraTranslator, type SakuraTranslatorConfig } from './sakura';
import { YoudaoTranslator, type YoudaoTranslatorConfig } from './youdao';

export type TranslatorConfig =
  | ({ kind: 'openai' } & LlmTranslatorConfig)
  | ({ kind: 'sakura' } & SakuraTranslatorConfig)
  | ({ kind: 'youdao' } & YoudaoTranslatorConfig);

export function createTranslator(
  config: TranslatorConfig,
): Promise<Translator> {
  switch (config.kind) {
    case 'openai':
      return Promise.resolve(new LlmTranslator(config));
    case 'sakura':
      return SakuraTranslator.create(config);
    case 'youdao':
      return new YoudaoTranslator(config).init();
  }
}
