// 配置表单与模型公示使用的元数据。
export {
  openAiProfiles,
  parseOpenAiProfileSelection,
} from './translator/llm-segment-profiles';
export type {
  openAiProfileId,
  OpenAiProfileSelection,
  ProfileValues,
} from './translator/llm-segment-profiles';
export { allowModels } from './translator/sakura-prompt';
export {
  chapterPresets,
  findChapterPresetGroup,
  getChapterModelPreset,
} from './translator/llm-chapter-presets';
export type { ChapterOutputFormat } from './translator/llm-chapter-output';
export type {
  ChapterPreset,
  ChapterPresetGroup,
  ChapterPresetId,
} from './translator/llm-chapter-presets';
