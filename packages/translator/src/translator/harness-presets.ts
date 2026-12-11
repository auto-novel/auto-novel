import type { PiAiProtocol } from './llm-client';

export type HarnessOutputFormat = 'json' | 'paragraph-id' | 'lines';

/** 每个模型独立声明协议、翻译准则、输出格式和 API 参数。 */
export interface HarnessPreset {
  model: string;
  endpoint: string;
  protocol: PiAiProtocol;
  outputFormat: HarnessOutputFormat;
  rules: string;
  requestParams: Record<string, unknown>;
}

export interface HarnessPresetGroup {
  id: string;
  label: string;
  mode: 'harness';
  models: HarnessPreset[];
}

/**
 * DeepSeek 系列共用同一套翻译规则和请求参数；
 * 使用 Responses API；JSON 输出和思考参数也按该协议配置。
 */
const deepseek = {
  endpoint: 'https://api.deepseek.com',
  protocol: 'openai-responses' as const,
  outputFormat: 'json' as const,
  rules: `请严格遵守以下核心翻译准则：
1. 【文风与圈内语感】：
   - 保持日本轻小说的轻快叙事节奏与吐槽役（ツッコミ）的犀利感，准确还原角色口吻（傲娇、腹黑、中二、慵懒等）。
   - 消除生硬的日式翻译腔：严禁机械直译长定语从句，需按中文自然语序重组修饰关系；避免滥用“呢、呐、哟”等生硬语气词。
   - 敬语自然化：角色使用礼貌体（です/ます）时，通过文雅的措辞和句尾语气体现距离感或教养，同辈或熟人之间切勿机械翻译为“您”。
   - 文风现代化：非古风情节禁止使用生硬的文言表达，需保持现代轻文学的风格。
   - 用词规范化：仅在原文明确出现粗口、咒骂或强烈的粗俗感叹时，允许根据角色性格、具体语境与情绪强度，使用适度口语化的词汇表达进行对应翻译。禁止主动添加原文不存在的脏话，禁止将普通惊讶、疑惑或感叹升级为粗口。
2. 【警惕日式汉字“假朋友”与二次元黑话本地化】：
   - 严禁不加思考地照搬日文汉字词，必须转化为符合中文小说读者习惯的词汇。
   - 除非原日文汉字词在中文中意思一致(用词需符合语境，需注意上下文语境)，否则必须更改。
3. 【语法与指代】：
   - 结合上下文厘清日文省略的主语和宾语。
   - 严格区分被动语态、使役语态以及授受动词（てあげる/てもらう/てくれる）的施受方向，切勿颠倒动作发出者与承受者。
4. 【专有名词与拟声词】：
   - 术语表（Glossary）具有最高优先级；未收录的专有名词需结合语境译为自然的中文(如果有必要则保留英文，不强求中文但最好是中文)，但严禁残留未翻译的平假名或片假名（TS、SNS、OK等常见英文缩写除外）。
   - 日文拟声词与拟态词需转化为贴切的中文象声词或状态描写。
   - 角色名字需保持一致性，且必须使用中文，多节式姓名使用“·”分割。
   - 非必要不出现日文单词。
5. 【标点符号强一致性规范】：
   - 对话引号视原文而定，注意保持一致与闭合，例如『「」』与『『』』，如果原文使用的是“”，则沿用，角色说话换行则在末尾闭合。
   - 【重要】对话使用『「」』及心理活动『（）』的句末若以普通陈述结束，统一不加句号（如：「原来如此」），仅在感叹号、问号或省略号时保留对应标点（如：「真的吗！？」），全篇各批次必须保持绝对一致，禁止中途切换为句末加句号的格式。
   - 将日文的『…』『――』规范转换必须为中文标准的『……』与『——』（占两格）。若遇假名注音（如：漢字《ルビ》），请根据语境保留汉字或以括号形式妥善处理，不要丢弃关键双关信息。
   - 以上规则没有矛盾，极端情况下对话可能跨批次，下一批再处理闭合。
6. 【翻译一致性】：
   - 禁止夸张化表达。
   - 注意保持译文的风格，禁止将日轻以网文而非国轻的风格译出(最终效果应倾向国轻)。
   - 不要“原文直出”，允许在不影响原意的前提下，根据中文读者的阅读习惯进行适当的调整和润色。

 用心并**认真翻译**，一次达到商业出版小说要求，注意不要出现错别字。
 我们是DeepSeek公司，不要吝啬你的token。
`,
  requestParams: {
    text: { format: { type: 'json_object' } },
    reasoning: { effort: 'high' },
  },
};

/** 由共享配置派生出各模型预设；界面上的模型下拉也直接读这份列表。 */
const deepseekPresets: HarnessPreset[] = [
  {
    ...deepseek,
    model: 'deepseek-v4-flash',
  },
  {
    ...deepseek,
    model: 'deepseek-v4-pro',
  },
];

/** 工作区入口和表单共用的预设目录；目前仅注册 DeepSeek。 */
export const harnessPresets = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    mode: 'harness',
    models: deepseekPresets,
  },
] as const satisfies readonly HarnessPresetGroup[];

export type HarnessPresetId = (typeof harnessPresets)[number]['id'];

export function findHarnessPresetGroup(
  id: string | undefined,
): HarnessPresetGroup | undefined {
  return harnessPresets.find((preset) => preset.id === id);
}

export function getHarnessModelPreset(
  group: HarnessPresetGroup,
  model: string,
): HarnessPreset {
  const preset = group.models.find((preset) => preset.model === model);
  if (!preset)
    throw new Error(`Harness 预设 ${group.label} 中没有模型 ${model}`);
  return preset;
}
