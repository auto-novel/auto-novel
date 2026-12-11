import type { KyInstance } from 'ky';

import {
  type Page,
  type WebNovelAuthor,
  type WebNovelChapter,
  type WebNovelListItem,
  type WebNovelMetadata,
  type WebNovelProvider,
  type WebNovelTocItem,
  type WebNovelAttention,
  WebNovelType,
  emptyPage,
} from './types';
import { CrawlerParseError } from '@/errors';
import {
  fetchDocument,
  numExtractor,
  parseJapanDateString,
  removePrefix,
  removeSuffix,
  stringToAttentionEnum,
} from './utils';

function parseWebNovelType(text: string): WebNovelType {
  if (text.startsWith('連載(完結)')) {
    return WebNovelType.Completed;
  }
  if (text.startsWith('連載(未完)') || text.startsWith('連載(連載中)')) {
    return WebNovelType.Ongoing;
  }
  if (text.startsWith('短編')) {
    return WebNovelType.ShortStory;
  }

  throw new CrawlerParseError(`无法解析的小说类型:${text}`);
}

/** 目录页内部结构：chapterNo 是当前显示顺序，不是稳定身份。 */
type RawTocEntry = {
  title: string;
  chapterNo?: string;
  createAt: string | null;
};

function parseTocFromEpisodeList(
  $list: Awaited<ReturnType<typeof fetchDocument>>,
): RawTocEntry[] {
  return $list('.episode-list__items')
    .first()
    .children('li')
    .map((_, li) => {
      const $li = $list(li);

      if ($li.hasClass('episode-list__chapter')) {
        return {
          title:
            $li.find('.episode-list__chapter-title').text().trim() ||
            $li.text().trim(),
          createAt: null,
        } satisfies RawTocEntry;
      }

      const $a = $li.find('a').first();
      if ($a.length === 0) {
        return {
          title: $li.text().trim(),
          createAt: null,
        } satisfies RawTocEntry;
      }

      const href = $a.attr('href') ?? '';
      const rawDate = $a.find('time.episode-list__date').text().trim();

      return {
        title:
          $a.find('.episode-list__title').text().trim() || $a.text().trim(),
        chapterNo: removeSuffix('.html')(removePrefix('./')(href)),
        createAt:
          parseJapanDateString('yyyy/MM/dd HH:mm', rawDate)?.toISOString() ??
          null,
      } satisfies RawTocEntry;
    })
    .get();
}

function extractEpisodeVid(
  $page: Awaited<ReturnType<typeof fetchDocument>>,
): string | undefined {
  const vid = $page('#n_vid').attr('data-vid')?.trim();
  return vid ? vid : undefined;
}

function parseAnalyzeVids(
  $analyze: Awaited<ReturnType<typeof fetchDocument>>,
): string[] {
  return $analyze('select[name="n_vid"] option')
    .toArray()
    .map((option) => $analyze(option).attr('value')?.trim() ?? '')
    .filter((value) => value !== '' && value !== '0');
}

function collectMetadataTag(
  tag: string,
  attentions: WebNovelAttention[],
  keywords: string[],
) {
  if (!tag) {
    return;
  }

  const attention = stringToAttentionEnum(tag);
  if (attention) {
    if (!attentions.includes(attention)) {
      attentions.push(attention);
    }
    return;
  }

  if (!keywords.includes(tag)) {
    keywords.push(tag);
  }
}

function parseTitle(
  $list: Awaited<ReturnType<typeof fetchDocument>>,
  detailTitle: string,
) {
  const itempropTitle = $list('span[itemprop=name]').first().text().trim();
  if (itempropTitle) {
    return itempropTitle;
  }

  return (
    detailTitle ||
    $list('#maind > div.ss')
      .first()
      .find('span[style*="font-size:120%"] a')
      .first()
      .text()
      .trim()
  );
}

function parseAuthor(
  $list: Awaited<ReturnType<typeof fetchDocument>>,
): WebNovelAuthor {
  const authorCell = $list('span[itemprop=author]').first();
  const authorLink =
    authorCell.find('a').first().length > 0
      ? authorCell.find('a').first()
      : $list('#maind > div.ss').first().find('a[href*="/user/"]').first();

  return {
    name: (authorCell.text().trim() || authorLink.text().trim()).trim(),
    link: authorLink.attr('href'),
  };
}

function parseReaderChapterTitle(
  $list: Awaited<ReturnType<typeof fetchDocument>>,
) {
  return $list('#honbun')
    .prevAll('span[style*="font-size:120%"]')
    .first()
    .text()
    .trim();
}

function parseIntroduction($list: Awaited<ReturnType<typeof fetchDocument>>) {
  const introductionCell = $list('#maind > div.ss').eq(1).clone();
  const hasReaderBody = introductionCell.find('#honbun').length > 0;

  if (hasReaderBody) {
    introductionCell.find('#maegaki, #maegaki_open, #honbun').remove();
    introductionCell.find('div[style*="text-align:right"]').remove();
    introductionCell.children('p').remove();
    introductionCell.children('span[style*="font-size:120%"]').remove();
  }

  introductionCell.find('br').replaceWith('\n');

  return introductionCell.text().trim();
}

export class Hameln implements WebNovelProvider {
  readonly id = 'hameln';
  readonly version = '1.0.0';

  client: KyInstance;

  /** novelId -> (data-vid -> 当前卷号)。 */
  private readonly chapterMaps = new Map<
    string,
    { mapping: Map<string, string>; expiresAt: number }
  >();

  private static readonly CHAPTER_MAP_TTL_MS = 6 * 60 * 60 * 1000;

  constructor(client: KyInstance) {
    this.client = client;
  }

  private chapterPageUrl(novelId: string, chapterNo: string): string {
    return chapterNo === 'default'
      ? `https://syosetu.org/novel/${novelId}`
      : `https://syosetu.org/novel/${novelId}/${chapterNo}.html`;
  }

  private getCachedChapterMap(novelId: string): Map<string, string> | undefined {
    const cached = this.chapterMaps.get(novelId);
    if (cached == null || cached.expiresAt <= Date.now()) {
      this.chapterMaps.delete(novelId);
      return undefined;
    }
    return cached.mapping;
  }

  private cacheChapterMap(novelId: string, mapping: Map<string, string>) {
    this.chapterMaps.set(novelId, {
      mapping,
      expiresAt: Date.now() + Hameln.CHAPTER_MAP_TTL_MS,
    });
  }

  private async fetchChapterPage(
    novelId: string,
    chapterNo: string,
  ): Promise<{
    $: Awaited<ReturnType<typeof fetchDocument>>;
    vid?: string;
  }> {
    const $ = await fetchDocument(
      this.client,
      this.chapterPageUrl(novelId, chapterNo),
    );
    return { $, vid: extractEpisodeVid($) };
  }

  private async resolveChapterMap(
    novelId: string,
    rawToc: readonly RawTocEntry[],
    $analyze?: Awaited<ReturnType<typeof fetchDocument>>,
  ): Promise<Map<string, string>> {
    const chapterEntries = rawToc.filter(
      (entry) => entry.chapterNo != null,
    );
    const chapterNoByVid = new Map<string, string>();
    const vids = $analyze ? parseAnalyzeVids($analyze) : [];
    if (vids.length === chapterEntries.length) {
      chapterEntries.forEach((entry, index) => {
        chapterNoByVid.set(vids[index]!, entry.chapterNo!);
      });
    } else {
      await Promise.all(
        chapterEntries.map(async (entry) => {
          try {
            const page = await this.fetchChapterPage(novelId, entry.chapterNo!);
            if (page.vid) {
              chapterNoByVid.set(page.vid, entry.chapterNo!);
            }
          } catch {
            // 单章抓取失败时保留 URL 序号，至少不阻断整本目录。
          }
        }),
      );
    }

    const mapping = new Map<string, string>();
    chapterNoByVid.forEach((chapterNo, vid) => {
      mapping.set(vid, chapterNo);
    });
    this.cacheChapterMap(novelId, mapping);
    return chapterNoByVid;
  }

  private async ensureChapterMap(novelId: string): Promise<Map<string, string>> {
    const cached = this.getCachedChapterMap(novelId);
    if (cached) return cached;

    const $analyze = await fetchDocument(
      this.client,
      `https://syosetu.org/?mode=ss_analyze2&nid=${novelId}`,
    ).catch(() => undefined);
    const vids = $analyze ? parseAnalyzeVids($analyze) : [];
    if (vids.length > 0) {
      const mapping = new Map<string, string>();
      vids.forEach((vid, index) => {
        mapping.set(vid, String(index + 1));
      });
      this.cacheChapterMap(novelId, mapping);
      return mapping;
    }

    // 没有解析页数据时退回完整目录抓取（单话作品等）。
    await this.getMetadata(novelId);
    return this.getCachedChapterMap(novelId) ?? new Map();
  }

  async getRank(
    _options: Record<string, string>,
  ): Promise<Page<WebNovelListItem>> {
    return emptyPage();
  }

  async getMetadata(novelId: string): Promise<WebNovelMetadata> {
    const [$list, $detail, $analyze] = await Promise.all([
      fetchDocument(this.client, `https://syosetu.org/novel/${novelId}`),
      fetchDocument(
        this.client,
        `https://syosetu.org/?mode=ss_detail&nid=${novelId}`,
      ),
      // アクセス解析页的 select 一次给出全部章节的 data-vid。
      fetchDocument(
        this.client,
        `https://syosetu.org/?mode=ss_analyze2&nid=${novelId}`,
      ).catch(() => undefined),
    ]);

    const optionalRow = (label: string) => {
      const cell = $detail('td')
        .toArray()
        .find((el) => $detail(el).text().trim() === label);
      return cell ? $detail(cell).next('td') : null;
    };

    const row = (label: string) => {
      const value = optionalRow(label);
      if (!value || value.length === 0) {
        throw new CrawlerParseError(`未找到字段：${label}`);
      }

      return value;
    };

    const attentions: WebNovelAttention[] = [];
    const keywords: string[] = [];

    const title = parseTitle(
      $list,
      optionalRow('タイトル')?.text().trim() ?? '',
    );
    if (!title) {
      throw new CrawlerParseError('标题解析失败');
    }
    const author = parseAuthor($list);

    const topBlock = $list('#maind > div.ss').first();
    topBlock.find('span[itemprop=genre] a').each((_, el) => {
      collectMetadataTag($list(el).text().trim(), attentions, keywords);
    });

    topBlock
      .find('a[href*="search/?mode=search"], a[href*="/search/"]')
      .each((_, el) => {
        collectMetadataTag($list(el).text().trim(), attentions, keywords);
      });

    const introduction = parseIntroduction($list);

    const points = numExtractor(row('総合評価').text().trim());
    const totalCharacters = numExtractor(row('合計文字数').text().trim()) ?? 0;
    const defaultCreateAt =
      parseJapanDateString(
        'yyyy年MM月dd日 HH:mm',
        row('掲載開始')
          .text()
          .replace(/\(.*?\)/g, '')
          .trim(),
      )?.toISOString() ?? null;

    const rawToc: RawTocEntry[] =
      $list('.episode-list__items').length > 0
        ? parseTocFromEpisodeList($list)
        : [
            {
              title: parseReaderChapterTitle($list) || title || '无名',
              chapterNo: 'default',
              createAt: defaultCreateAt,
            },
          ];

    // ハーメルン 的 {volume}.html 只是当前显示顺序，稳定主键是章节页的
    // #n_vid[data-vid]。优先使用一次返回全部 vid 的 ss_analyze2 页面。
    const chapterNoByVid = await this.resolveChapterMap(
      novelId,
      rawToc,
      $analyze,
    );
    const vidByChapterNo = new Map<string, string>();
    chapterNoByVid.forEach((chapterNo, vid) => {
      vidByChapterNo.set(chapterNo, vid);
    });
    const toc: WebNovelTocItem[] = rawToc.map((entry) => ({
      title: entry.title,
      chapterId:
        entry.chapterNo == null
          ? null
          : (vidByChapterNo.get(entry.chapterNo) ?? entry.chapterNo),
      createAt: entry.createAt,
    }));

    const typeCell = row('話数');
    if (!typeCell) {
      throw new Error('Failed to find row: 話数');
    }
    const type = parseWebNovelType(typeCell.text().trim());

    return {
      title,
      authors: [author],
      type,
      attentions,
      keywords,
      points,
      totalCharacters,
      introduction,
      toc,
    };
  }

  async getChapter(
    novelId: string,
    chapterId: string,
  ): Promise<WebNovelChapter> {
    const mapping = await this.ensureChapterMap(novelId);
    const isStableId = mapping.has(chapterId);
    // 兼容旧目录：历史数据把 URL 卷号直接当作 chapterId。
    let locator = isStableId ? mapping.get(chapterId)! : chapterId;

    let page: {
      $: Awaited<ReturnType<typeof fetchDocument>>;
      vid?: string;
    };
    try {
      page = await this.fetchChapterPage(novelId, locator);
    } catch (error) {
      if (!isStableId) throw error;
      this.chapterMaps.delete(novelId);
      const rebuilt = await this.ensureChapterMap(novelId);
      const newLocator = rebuilt.get(chapterId);
      if (newLocator == null) throw error;
      locator = newLocator;
      page = await this.fetchChapterPage(novelId, locator);
    }

    if (isStableId && page.vid != null && page.vid !== chapterId) {
      // 源站发生插入/重排，缓存里的卷号已失效，重建映射后重试一次。
      this.chapterMaps.delete(novelId);
      const rebuilt = await this.ensureChapterMap(novelId);
      const newLocator = rebuilt.get(chapterId);
      if (newLocator == null) {
        throw new CrawlerParseError(`无法解析章节唯一 ID：${chapterId}`);
      }
      locator = newLocator;
      page = await this.fetchChapterPage(novelId, locator);
      if (page.vid != null && page.vid !== chapterId) {
        throw new CrawlerParseError(`章节唯一 ID 与源站不一致：${chapterId}`);
      }
    }

    const $ = page.$;
    const paragraphs = $('div#honbun')
      .first()
      .find('p')
      .map((_, el) => {
        const $el = $(el);
        $el.find('rp, rt').remove();
        return $el;
      })
      .filter((_, el) => Boolean(el.attr('id')))
      .map((_, el) => el.text())
      .get();

    return { paragraphs };
  }
}
