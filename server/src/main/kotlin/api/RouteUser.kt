package api

import api.plugins.authenticateDb
import api.plugins.user
import infra.common.FavoredNovelExport
import infra.common.FavoredNovelExportItem
import infra.user.UserFavored
import infra.user.UserFavoredList
import infra.user.UserFavoredRepository
import infra.web.repository.WebNovelFavoredRepository
import infra.wenku.repository.WenkuNovelFavoredRepository
import io.ktor.resources.*
import io.ktor.server.resources.*
import io.ktor.server.routing.*
import kotlinx.datetime.Clock
import kotlinx.datetime.Instant
import kotlinx.serialization.Serializable
import org.koin.ktor.ext.inject

@Resource("/user")
private class UserRes {
    @Resource("/favored")
    class Favored(val parent: UserRes) {
        @Resource("/export")
        class Export(
            val parent: Favored,
            val type: String? = null,
            val favoredId: String? = null,
        )
    }
}

fun Route.routeUser() {
    val service by inject<UserApi>()

    authenticateDb {
        get<UserRes.Favored.Export> { loc ->
            val user = call.user()
            call.tryRespond {
                service.exportFavored(user.id, loc.type, loc.favoredId)
            }
        }
        get<UserRes.Favored> {
            val user = call.user()
            call.tryRespond {
                service.listFavored(user.id)
            }
        }
    }
}

@Serializable
data class FavoredExportDto(
    val version: Int,
    val exportedAt: Instant,
    val folders: List<FavoredExportFolderDto>,
)

@Serializable
data class FavoredExportFolderDto(
    val type: String,
    val id: String,
    val title: String,
    val novels: List<FavoredNovelExportItem>,
)

internal fun validateFavoredExportQuery(type: String?, favoredId: String?) {
    if (type != null && type != "web" && type != "wenku") throwBadRequest("收藏类型无效")
    if (favoredId != null && type == null) throwBadRequest("指定收藏夹时必须指定类型")
}

internal fun selectExportFolders(folders: List<UserFavored>, favoredId: String?): List<UserFavored> {
    if (favoredId == null) return folders
    return listOf(folders.find { it.id == favoredId } ?: throwNotFound("收藏夹不存在"))
}

internal fun exportFolders(
    type: String,
    folders: List<UserFavored>,
    novels: List<FavoredNovelExport>,
): List<FavoredExportFolderDto> {
    val byFolder = novels.groupBy { it.favoredId }
    return folders.map { folder ->
        FavoredExportFolderDto(type, folder.id, folder.title, byFolder[folder.id].orEmpty().map { it.novel })
    }
}

class UserApi(
    private val userFavoredRepo: UserFavoredRepository,
    private val webFavoredRepo: WebNovelFavoredRepository,
    private val wenkuFavoredRepo: WenkuNovelFavoredRepository,
) {
    suspend fun exportFavored(
        userId: String,
        type: String?,
        favoredId: String?,
    ): FavoredExportDto {
        validateFavoredExportQuery(type, favoredId)
        val favored = listFavored(userId)
        val web = if (type == null || type == "web") selectExportFolders(favored.favoredWeb, favoredId) else emptyList()
        val wenku = if (type == null || type == "wenku") selectExportFolders(favored.favoredWenku, favoredId) else emptyList()
        val webNovels = webFavoredRepo.exportFavoredNovels(userId, web.map { it.id })
        val wenkuNovels = wenkuFavoredRepo.exportFavoredNovels(userId, wenku.map { it.id })
        return FavoredExportDto(
            version = 1,
            exportedAt = Clock.System.now(),
            folders = exportFolders("web", web, webNovels) + exportFolders("wenku", wenku, wenkuNovels),
        )
    }

    suspend fun listFavored(userId: String): UserFavoredList {
        return userFavoredRepo.getFavoredList(userId)
            ?: throwNotFound("用户不存在")
    }
}
