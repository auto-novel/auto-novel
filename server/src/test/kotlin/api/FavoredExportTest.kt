package api

import com.mongodb.MongoClientSettings
import infra.common.FavoredNovelExport
import infra.common.FavoredNovelExportItem
import infra.user.UserFavored
import infra.web.repository.webFavoredExportLookup
import infra.wenku.repository.wenkuFavoredExportLookup
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.core.spec.style.DescribeSpec
import io.kotest.matchers.shouldBe
import io.ktor.http.HttpStatusCode
import kotlinx.datetime.Instant
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.bson.BsonDocument

class FavoredExportTest : DescribeSpec({
    describe("收藏导出") {
        val folders = listOf(UserFavored("default", "默认"), UserFavored("empty", "空夹"))

        it("支持全量、类型全量和单夹，拒绝非法参数与非本人收藏夹") {
            validateFavoredExportQuery(null, null)
            validateFavoredExportQuery("web", null)
            validateFavoredExportQuery("wenku", "default")
            selectExportFolders(folders, null) shouldBe folders
            selectExportFolders(folders, "empty") shouldBe listOf(folders[1])
            shouldThrow<HttpException> { validateFavoredExportQuery(null, "default") }.status shouldBe HttpStatusCode.BadRequest
            shouldThrow<HttpException> { validateFavoredExportQuery("other", null) }.status shouldBe HttpStatusCode.BadRequest
            shouldThrow<HttpException> { selectExportFolders(folders, "someone-elses-folder") }.status shouldBe HttpStatusCode.NotFound
        }

        it("按收藏夹关联两类小说，保留空夹，JSON 仅包含导出字段") {
            val web = FavoredNovelExportItem("syosetu", "n1", "原题", "译题")
            val wenku = FavoredNovelExportItem(novelId = "123", title = "文库")
            val dto = FavoredExportDto(
                version = 1,
                exportedAt = Instant.parse("2026-01-01T00:00:00Z"),
                folders = exportFolders("web", folders, listOf(FavoredNovelExport("default", web))) +
                    exportFolders("wenku", listOf(UserFavored("default", "文库夹")), listOf(FavoredNovelExport("default", wenku))),
            )
            dto.folders.map { it.novels } shouldBe listOf(listOf(web), emptyList(), listOf(wenku))
            val json = Json { explicitNulls = false }
            val output = json.parseToJsonElement(json.encodeToString(dto)).jsonObject
            output.keys shouldBe setOf("version", "exportedAt", "folders")
            output["version"]!!.jsonPrimitive.int shouldBe 1
            output["exportedAt"]!!.jsonPrimitive.content shouldBe "2026-01-01T00:00:00Z"
            val exportedFolders = output["folders"]!!.jsonArray
            exportedFolders[0].jsonObject.keys shouldBe setOf("type", "id", "title", "novels")
            exportedFolders[0].jsonObject["novels"]!!.jsonArray[0].jsonObject.keys shouldBe setOf("providerId", "novelId", "title", "titleZh")
            exportedFolders[2].jsonObject["novels"]!!.jsonArray[0].jsonObject.keys shouldBe setOf("novelId", "title")
        }

        it("两类批量关联均在 lookup 内只投影所需字段") {
            val registry = MongoClientSettings.getDefaultCodecRegistry()
            val web = webFavoredExportLookup().toBsonDocument(BsonDocument::class.java, registry)["\$lookup"]!!.asDocument()
            val wenku = wenkuFavoredExportLookup().toBsonDocument(BsonDocument::class.java, registry)["\$lookup"]!!.asDocument()
            web.getString("localField").value shouldBe "novelId"
            wenku.getString("foreignField").value shouldBe "_id"
            val webProjection = web.getArray("pipeline")[0].asDocument().getDocument("\$project")
            webProjection.keys shouldBe setOf("_id", "providerId", "titleZh", "novelId", "title")
            webProjection.getString("novelId").value shouldBe "\$bookId"
            webProjection.getString("title").value shouldBe "\$titleJp"
            val wenkuProjection = wenku.getArray("pipeline")[0].asDocument().getDocument("\$project")
            wenkuProjection.keys shouldBe setOf("_id", "title", "titleZh", "novelId")
            wenkuProjection.getDocument("novelId").getString("\$toString").value shouldBe "\$_id"
        }
    }
})
