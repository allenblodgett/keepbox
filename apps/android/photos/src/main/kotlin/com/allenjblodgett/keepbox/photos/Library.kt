package com.allenjblodgett.keepbox.photos

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import com.allenjblodgett.keepbox.core.MediaAsset
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.core.RenditionKind
import com.allenjblodgett.keepbox.core.TimelineQuery
import com.allenjblodgett.keepbox.core.renditionUrl
import com.allenjblodgett.keepbox.core.setFavorite
import com.allenjblodgett.keepbox.core.timeline
import com.allenjblodgett.keepbox.core.trashMedia
import com.allenjblodgett.keepbox.core.restoreMedia
import com.allenjblodgett.keepbox.core.deleteMediaForever
import com.allenjblodgett.keepbox.core.album
import com.allenjblodgett.keepbox.core.removeFromAlbum
import java.time.YearMonth
import java.time.ZoneId

/** What the timeline shows. */
enum class Filter(val label: String) { All("All items"), Photos("Photos"), Videos("Videos"), Favorites("Favorites") }

/**
 * The library as the timeline and viewer share it: the loaded photos, a page at
 * a time, with the filter and order (as on the iPhone).
 */
class Library(
    val client: KeepboxClient,
    private val onSignedOut: () -> Unit,
    /** A fixed part of the query: one person's or one place's photos. */
    private val base: TimelineQuery = TimelineQuery(),
    /** An album's photos instead of the timeline. */
    val albumId: java.util.UUID? = null,
    /** After photos come back out of the trash (the library shows them again). */
    private val onRestored: () -> Unit = {},
) {
    /** The library's trash: restore or delete for good instead of delete. */
    val isTrash get() = base.trashed

    var assets by mutableStateOf<List<MediaAsset>>(emptyList())
        private set
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var filter by mutableStateOf(Filter.All)
        private set
    var oldestFirst by mutableStateOf(false)
        private set
    private var cursor: String? = null
    private var end = false

    private val query
        get() = base.copy(
            favorites = filter == Filter.Favorites,
            kind = when (filter) { Filter.Photos -> "photo"; Filter.Videos -> "video"; else -> null },
            oldestFirst = oldestFirst,
        )

    suspend fun reload() {
        cursor = null
        end = false
        assets = emptyList()
        loadMore()
    }

    /** The next page, unless one is loading or there are no more. */
    suspend fun loadMore() {
        if (loading || end) return
        loading = true
        try {
            if (albumId != null) {
                val album = client.album(albumId)
                albumTitle = album.title
                assets = album.items.filter(::matches).let { if (oldestFirst) it.sortedBy { a -> a.sortAt } else it }
                end = true
            } else {
                val page = client.timeline(query, cursor, limit = 200)
                val seen = assets.mapTo(HashSet()) { it.id }
                assets = assets + page.items.filter { it.id !in seen }
                cursor = page.nextCursor
                end = page.nextCursor == null
            }
            error = null
        } catch (_: KeepboxError.Unauthorized) {
            onSignedOut()
        } catch (e: Exception) {
            error = e.message
        } finally {
            loading = false
        }
    }

    /** An album's title, once loaded. */
    var albumTitle by mutableStateOf<String?>(null)
        private set

    private fun matches(a: MediaAsset) = when (filter) {
        Filter.All -> true
        Filter.Photos -> !a.isVideo
        Filter.Videos -> a.isVideo
        Filter.Favorites -> a.favorite
    }

    suspend fun show(filter: Filter, oldestFirst: Boolean = this.oldestFirst) {
        this.filter = filter
        this.oldestFirst = oldestFirst
        reload()
    }

    suspend fun toggleFavorite(asset: MediaAsset) {
        val now = !asset.favorite
        replace(asset.copy(favorite = now))
        try {
            client.setFavorite(asset.id, now)
            if (filter == Filter.Favorites && !now) assets = assets.filter { it.id != asset.id }
        } catch (e: Exception) {
            replace(asset)
            throw e
        }
    }

    /** To the library's trash (restorable for 30 days). */
    suspend fun trash(asset: MediaAsset) {
        client.trashMedia(listOf(asset.id))
        assets = assets.filter { it.id != asset.id }
    }

    /** Several at once (multi-select): favorite or not. */
    suspend fun setFavorite(ids: Set<java.util.UUID>, favorite: Boolean) {
        ids.forEach { client.setFavorite(it, favorite) }
        assets = assets.map { if (it.id in ids) it.copy(favorite = favorite) else it }
        if (filter == Filter.Favorites && !favorite) assets = assets.filter { it.id !in ids }
    }

    suspend fun trash(ids: Set<java.util.UUID>) {
        client.trashMedia(ids.toList())
        assets = assets.filter { it.id !in ids }
    }

    /** Out of the trash, back in the library. */
    suspend fun restore(ids: Set<java.util.UUID>) {
        client.restoreMedia(ids.toList())
        assets = assets.filter { it.id !in ids }
        onRestored()
    }

    /** For good (trashed photos only). */
    suspend fun deleteForever(ids: Set<java.util.UUID>) {
        client.deleteMediaForever(ids.toList())
        assets = assets.filter { it.id !in ids }
    }

    /** Out of this album (they stay in the library). */
    suspend fun removeFromAlbum(ids: Set<java.util.UUID>) {
        val album = albumId ?: return
        client.removeFromAlbum(album, ids.toList())
        assets = assets.filter { it.id !in ids }
    }

    /** After the info panel changed one. */
    fun updated(asset: MediaAsset) = replace(asset)

    private fun replace(asset: MediaAsset) {
        assets = assets.map { if (it.id == asset.id) asset else it }
    }

    /** A rendition as an image request, with the sign-in header. */
    fun image(context: Context, asset: MediaAsset, kind: RenditionKind): ImageRequest =
        ImageRequest.Builder(context)
            .data(client.renditionUrl(asset, kind))
            .httpHeaders(NetworkHeaders.Builder().apply { client.authorization?.let { set("Authorization", it) } }.build())
            .memoryCacheKey("${asset.id}-${kind.name}-${asset.renditions}")
            .build()
}

/** Any signed-in image by URL (album and place covers, face crops). */
fun KeepboxClient.image(context: Context, url: String): ImageRequest =
    ImageRequest.Builder(context)
        .data(url)
        .httpHeaders(NetworkHeaders.Builder().apply { authorization?.let { set("Authorization", it) } }.build())
        .build()

/** "November 2026": the timeline's sections. */
fun MediaAsset.month(): YearMonth = YearMonth.from((takenAt ?: sortAt).atZone(ZoneId.systemDefault()))
