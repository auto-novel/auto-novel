package infra.common

import kotlinx.serialization.Serializable

@Serializable
data class FavoredNovelExport(
    val favoredId: String,
    val novel: FavoredNovelExportItem,
)

@Serializable
data class FavoredNovelExportItem(
    val providerId: String? = null,
    val novelId: String,
    val title: String,
    val titleZh: String? = null,
)
