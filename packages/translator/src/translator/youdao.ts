import type { KyInstance } from 'ky';

import type { Logger, Translator } from '@/types';
import { bindExecutor } from '@/executor';
import type {
  SegmentBackend,
  SegmentTranslateRequest,
  SegmentExecutorOptions,
} from '@/executor/segment/types';
import { TranslationUnavailable } from '@/errors';
import { createYoudaoApi } from './youdao-client';
import { createGlossaryCodec } from './youdao-glossary';
import { SegmentExecutor } from '@/executor/segment/executor';

function detectLanguage(text: string) {
  const hangul =
    /[\u1100-\u11FF\u3130-\u318F\u3200-\u321E\u3260-\u327E\uA960-\uA97F\uAC00-\uD7AF\uD7B0-\uD7FF\uFFA0-\uFFDC]/;
  if (hangul.test(text)) return 'ko';
  if (/[\u3041-\u3096\u30A1-\u30FA\u4E00-\u9FAF]/.test(text)) return 'ja';
  if (/[a-zA-Z]/.test(text)) return 'en';
  return 'auto';
}

export type YoudaoTranslatorConfig = SegmentExecutorOptions & {
  client: KyInstance;
  log?: Logger;
};

export class YoudaoTranslator implements Translator {
  readonly trusted = true;
  private api: ReturnType<typeof createYoudaoApi>;
  readonly log: Logger;
  readonly translate: Translator['translate'];

  constructor(config: YoudaoTranslatorConfig) {
    this.api = createYoudaoApi(config.client);
    this.log = config.log ?? (() => {});

    const backend: SegmentBackend = {
      log: this.log,
      translate: (request) => this.translateSegment(request),
    };
    this.translate = bindExecutor(this, new SegmentExecutor(backend, config));
  }

  async init() {
    try {
      try {
        await this.api.rlog();
      } catch {
        this.log(
          '无法访问有道 rlog，请临时关闭广告屏蔽插件，或将 rlogs.youdao.com 加入白名单',
        );
      }
      await this.api.refreshKey();
    } catch {
      this.log('无法获得Key，使用默认值');
    }
    return this;
  }

  async translateSegment({
    lines,
    context,
    signal,
  }: SegmentTranslateRequest): Promise<string[]> {
    // 有道不支持提示词术语表，先用占位符替换，译完再还原。
    const codec = createGlossaryCodec(context?.glossary ?? {});
    const text = codec.encode(lines).join('\n');
    const translate = (lang: string) =>
      this.api.webtranslate(text, lang, { signal });
    let { raw: decoded, json: decodedJson } = await translate(
      detectLanguage(text),
    );

    if (decodedJson === undefined) {
      this.log(`　错误：${decoded}`);
      throw new TranslationUnavailable('有道翻译返回了无法解析的结果');
    }

    switch (decodedJson.code) {
      case 0:
        break;
      case 20:
        this.log('错误：要翻译的文本过长');
        throw new TranslationUnavailable('分段过长，有道无法翻译');
      case 30:
        this.log('错误：无法进行有效的翻译');
        throw new TranslationUnavailable('有道无法进行有效的翻译');
      case 40: {
        this.log('警告：语言类型错误，正在尝试自动修复');
        const langs = ['en', 'ja', 'ko'] as const;
        let repaired = false;
        for (const lang of langs) {
          signal?.throwIfAborted();
          const result = await translate(lang);
          if (result.json?.code !== 0) continue;
          decoded = result.raw;
          decodedJson = result.json;
          this.log(`修正成功：已使用 ${lang} 重新翻译`);
          repaired = true;
          break;
        }
        if (!repaired) {
          throw new TranslationUnavailable('有道无法判断原文语言');
        }
        break;
      }
      case 50:
        this.log('错误：无效的 key');
        throw new TranslationUnavailable('有道翻译密钥无效');
      case 60:
        this.log('错误：无词典结果，仅在获取词典结果生效');
        throw new TranslationUnavailable('有道未返回词典结果');
      default:
        this.log(`未知错误：${decoded}`);
        throw new TranslationUnavailable(
          `有道翻译未知错误：${decodedJson.code}`,
        );
    }

    const result = decodedJson.translateResult?.map((it) =>
      it.map((item) => item.tgt.trimEnd()).join(''),
    );
    if (!result) {
      this.log(`　错误：${decoded}`);
      throw new TranslationUnavailable('有道未返回译文');
    }

    return codec.decode(result);
  }
}
