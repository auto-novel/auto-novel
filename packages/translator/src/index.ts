export { TranslationScheduler } from './scheduler';
export type { SchedulerOptions, InputReservation } from './scheduler';
export { createTranslator } from './translator';
export type { TranslatorConfig } from './translator';

// 约定：自定义翻译器只需实现 Translator。
export type {
  Glossary,
  Logger,
  Translator,
  TranslationText,
  TranslationHistory,
  TranslationExecution,
  TranslationUpdate,
  TranslationTask,
} from './types';
