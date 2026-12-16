package infra.web.datasource.providers

import infra.common.Page
import infra.common.emptyPage
import infra.web.WebNovelAttention
import infra.web.WebNovelAuthor
import infra.web.WebNovelType
import io.ktor.client.*
import io.ktor.client.plugins.cookies.*
import io.ktor.client.request.*
import io.ktor.http.*
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import java.util.concurrent.ConcurrentHashMap

class Hameln(
    private val client: HttpClient,
    useProxy: Boolean,
) : WebNovelProvider {
    private data class ChapterMapCache(
        val mapping: Map<String, String>,
        val expiresAt: Long,
    )

    /** novelId -> (data-vid -> 当前卷号)。 */
    private val chapterMaps = ConcurrentHashMap<String, ChapterMapCache>()

    companion object {
        const val id = "hameln"
        private const val CHAPTER_MAP_TTL_MS = 6 * 60 * 60 * 1000L

        private const val URL_ORIGIN = "https://syosetu.org"
        private const val URL_PROXY = "https://hml.xkvi.top"

        suspend fun addCookies(cookies: CookiesStorage, token: String) {
            cookies.addCookie(
                URL_ORIGIN,
                Cookie(name = "over18", value = "off", domain = ".syosetu.org")
            )
            cookies.addCookie(
                URL_PROXY,
                Cookie(name = "token", value = token, domain = ".hml.xkvi.top")
            )
        }
    }

    private val baseUrl =
        if (useProxy) URL_PROXY else URL_ORIGIN

    override suspend fun getRank(options: Map<String, String>): Page<RemoteNovelListItem> {
        return emptyPage()
    }

    private fun chapterUrl(novelId: String, chapterNo: String): String =
        if (chapterNo == "default") "$baseUrl/novel/$novelId"
        else "$baseUrl/novel/$novelId/$chapterNo.html"

    private fun cachedChapterMap(novelId: String): Map<String, String>? {
        val cached = chapterMaps[novelId] ?: return null
        if (cached.expiresAt <= System.currentTimeMillis()) {
            chapterMaps.remove(novelId, cached)
            return null
        }
        return cached.mapping
    }

    private fun cacheChapterMap(novelId: String, mapping: Map<String, String>) {
        chapterMaps[novelId] = ChapterMapCache(
            mapping = mapping,
            expiresAt = System.currentTimeMillis() + CHAPTER_MAP_TTL_MS,
        )
    }

    private suspend fun fetchChapterDocument(
        novelId: String,
        chapterNo: String,
    ): Document = client.get(chapterUrl(novelId, chapterNo)).document()

    private fun extractEpisodeVid(doc: Document): String? =
        doc.selectFirst("#n_vid")?.attr("data-vid")?.trim()?.takeIf { it.isNotEmpty() }

    private fun parseAnalyzeVids(doc: Document): List<String> =
        doc.select("select[name=n_vid] option").mapNotNull { option ->
            option.attr("value").trim().takeIf { it.isNotEmpty() && it != "0" }
        }

    /**
     * ハーメルン 的 {volume}.html 只是当前显示顺序，稳定主键是章节页的
     * #n_vid[data-vid]。优先使用一次返回全部 vid 的 ss_analyze2 页面。
     */
    private suspend fun attachStableChapterIds(
        novelId: String,
        toc: List<RemoteNovelMetadata.TocItem>,
    ): List<RemoteNovelMetadata.TocItem> {
        val analyzeDoc = runCatching {
            client.get("$baseUrl/?mode=ss_analyze2&nid=$novelId").document()
        }.getOrNull()
        val chapterItems = toc.filter { it.chapterId != null }
        val vids = analyzeDoc?.let(::parseAnalyzeVids).orEmpty()

        val pairs: List<Pair<RemoteNovelMetadata.TocItem, String?>> =
            if (vids.size == chapterItems.size) {
                chapterItems.mapIndexed { index, item -> item to vids[index] }
            } else {
                val semaphore = Semaphore(4)
                coroutineScope {
                    chapterItems.map { item ->
                        async {
                            val vid = semaphore.withPermit {
                                runCatching {
                                    extractEpisodeVid(
                                        fetchChapterDocument(novelId, item.chapterId!!)
                                    )
                                }.getOrNull()
                            }
                            item to vid
                        }
                    }.awaitAll()
                }
            }

        val mapping = pairs.mapNotNull { (item, vid) ->
            vid?.let { it to item.chapterId!! }
        }.toMap()
        cacheChapterMap(novelId, mapping)

        var chapterIndex = 0
        return toc.map { item ->
            if (item.chapterId == null) {
                item
            } else {
                val stableId = pairs.getOrNull(chapterIndex)?.second
                chapterIndex++
                if (stableId != null) item.copy(chapterId = stableId) else item
            }
        }
    }

    private suspend fun chapterMap(novelId: String): Map<String, String> {
        cachedChapterMap(novelId)?.let { return it }
        // 缓存缺失时用一次目录解析补齐（通常由 getMetadata 预热）。
        runCatching { getMetadata(novelId) }
        return cachedChapterMap(novelId) ?: emptyMap()
    }

    override suspend fun getMetadata(novelId: String): RemoteNovelMetadata {
        val (doc1, doc2) = coroutineScope {
            val url1 = "$baseUrl/novel/$novelId"
            val url2 = "$baseUrl/?mode=ss_detail&nid=$novelId"
            return@coroutineScope listOf(
                async { client.get(url1).document() },
                async { client.get(url2).document() },
            ).awaitAll()
        }

        val mainEl = doc2.getElementById("main")!!

        fun row(label: String) = mainEl
            .selectFirst("td:matches(^$label\$)")!!
            .nextElementSibling()!!

        val title = row("タイトル")
            .text()

        val author = row("作者")
            .let { el ->
                WebNovelAuthor(
                    name = el.text(),
                    link = el.selectFirst("a")
                        ?.attr("href")
                        ?.replace(baseUrl, URL_ORIGIN),
                )
            }

        val type = row("話数")
            .text()
            .let {
                when {
                    it.startsWith("連載(完結)") -> WebNovelType.已完结
                    it.startsWith("連載(未完)") -> WebNovelType.连载中
                    it.startsWith("連載(連載中)") -> WebNovelType.连载中
                    it.startsWith("短編") -> WebNovelType.短篇
                    else -> throw RuntimeException("无法解析的小说类型:$it")
                }
            }

        val attentions = mutableSetOf<WebNovelAttention>()
        val keywords = mutableListOf<String>()
        row("原作").select("a").map { it.text() }.forEach {
            keywords.add(it)
        }
        listOf("タグ", "必須タグ")
            .flatMap { row(it).select("a") }
            .map { it.text() }
            .forEach {
                when (it) {
                    "残酷な描写" -> attentions.add(WebNovelAttention.残酷描写)
                    "R-15" -> attentions.add(WebNovelAttention.R15)
                    "R-18" -> attentions.add(WebNovelAttention.R18)
                    else -> keywords.add(it)
                }
            }

        val points = row("総合評価")
            .text()
            .filter { it.isDigit() }
            .toIntOrNull()

        val totalCharacters = row("合計文字数")
            .text()
            .filter { it.isDigit() }
            .toInt()

        val introduction = row("あらすじ")
            .text()

        val rawToc = when {
            doc1.selectFirst(".episode-list__items") != null -> {
                doc1.selectFirst(".episode-list__items")!!.children()
                    .filter { it.tagName() == "li" }
                    .map { li ->
                        if (li.hasClass("episode-list__chapter")) {
                            RemoteNovelMetadata.TocItem(
                                title = li.selectFirst(".episode-list__chapter-title")
                                    ?.text()
                                    ?.ifBlank { li.text() }
                                    ?: li.text(),
                            )
                        } else {
                            val a = li.selectFirst("a")
                            if (a == null) {
                                RemoteNovelMetadata.TocItem(title = li.text())
                            } else {
                                val rawDate = a.selectFirst("time.episode-list__date")
                                    ?.text()
                                    ?.trim()
                                RemoteNovelMetadata.TocItem(
                                    title = a.selectFirst(".episode-list__title")
                                        ?.text()
                                        ?.ifBlank { a.text() }
                                        ?: a.text(),
                                    chapterId = a.attr("href")
                                        .removePrefix("./")
                                        .removeSuffix(".html"),
                                    createAt = rawDate
                                        ?.takeIf { it.isNotBlank() }
                                        ?.let { parseJapanDateString("yyyy/MM/dd HH:mm", it) },
                                )
                            }
                        }
                    }
            }

            doc1.selectFirst("span[itemprop=name]") != null -> {
                doc1.select("tbody > tr").map { trTag ->
                    trTag.selectFirst("a")?.let {
                        val chapterId = it.attr("href").removePrefix("./").removeSuffix(".html")
                        RemoteNovelMetadata.TocItem(
                            title = it.text(),
                            chapterId = chapterId,
                            createAt = parseJapanDateString(
                                "yyyy年MM月dd日 HH:mm",
                                trTag.selectFirst("nobr")!!.childNode(0)
                                    .let { node -> if (node is Element) node.text() else node.toString() }
                                    .replace("\\(.*?\\)".toRegex(), "")
                            ),
                        )
                    } ?: RemoteNovelMetadata.TocItem(
                        title = trTag.text(),
                    )
                }
            }

            else -> {
                listOf(
                    RemoteNovelMetadata.TocItem(
                        title = "无名",
                        chapterId = "default",
                    )
                )
            }
        }
        val toc = attachStableChapterIds(novelId, rawToc)

        return RemoteNovelMetadata(
            title = title,
            authors = listOf(author),
            type = type,
            attentions = attentions.toList(),
            keywords = keywords,
            points = points,
            totalCharacters = totalCharacters,
            introduction = introduction,
            toc = toc,
        )
    }

    override suspend fun getChapter(novelId: String, chapterId: String): RemoteChapter {
        var mapping = chapterMap(novelId)
        val isStableId = mapping.containsKey(chapterId)
        // 兼容旧目录：历史数据把 URL 卷号直接当作 chapterId。
        var chapterNo = mapping[chapterId] ?: chapterId

        var doc = try {
            fetchChapterDocument(novelId, chapterNo)
        } catch (e: Exception) {
            if (!isStableId) throw e
            chapterMaps.remove(novelId)
            mapping = chapterMap(novelId)
            chapterNo = mapping[chapterId] ?: throw e
            fetchChapterDocument(novelId, chapterNo)
        }

        if (isStableId) {
            val actualId = extractEpisodeVid(doc)
            if (actualId != null && actualId != chapterId) {
                // 源站发生插入/重排，缓存里的卷号已失效，重建后重试一次。
                chapterMaps.remove(novelId)
                mapping = chapterMap(novelId)
                chapterNo = mapping[chapterId]
                    ?: throw RuntimeException("无法解析章节唯一 ID：$chapterId")
                doc = fetchChapterDocument(novelId, chapterNo)
                if (extractEpisodeVid(doc).let { it != null && it != chapterId }) {
                    throw RuntimeException("章节唯一 ID 与源站不一致：$chapterId")
                }
            }
        }

        val paragraphs = doc
            .selectFirst("div#honbun")!!
            .getElementsByTag("p")
            .apply {
                select("rp").remove()
                select("rt").remove()
            }
            .filter { it -> it.id().isNotEmpty() }
            .map { it.text() }
        return RemoteChapter(paragraphs = paragraphs)
    }
}