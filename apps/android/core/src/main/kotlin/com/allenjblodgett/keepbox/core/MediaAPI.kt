package com.allenjblodgett.keepbox.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID

/** A photo or video in a library (CLOUD-4), as the timeline lists it. */
@Serializable
data class MediaAsset(
    val id: Id,
    val spaceId: Id,
    val kind: String,
    val mimeType: String,
    val originalName: String? = null,
    val title: String? = null,
    val takenAt: Time? = null,
    val sortAt: Time,
    val width: Int? = null,
    val height: Int? = null,
    val durationMs: Int? = null,
    val rating: Int = 0,
    val favorite: Boolean = false,
    val archived: Boolean = false,
    val renditions: Renditions = Renditions(),
) {
    /** Each rendition's version (null: not made yet). */
    @Serializable
    data class Renditions(val thumb: String? = null, val preview: String? = null, val poster: String? = null, val video: String? = null)

    val isVideo get() = kind == "video"
    val aspectRatio: Float? get() = if (width != null && height != null && height > 0) width.toFloat() / height else null
}

/** One asset with its details (camera, place, tags, albums), for the viewer's info. */
@Serializable
data class MediaAssetDetail(
    val description: String? = null,
    val sizeBytes: Long? = null,
    val camera: Camera? = null,
    val location: Location? = null,
    val tags: List<Tag> = emptyList(),
    val albums: List<AlbumRef> = emptyList(),
    val role: String? = null,
) {
    @Serializable
    data class Camera(
        val make: String? = null, val model: String? = null, val lens: String? = null, val iso: Int? = null,
        val fNumber: Double? = null, val exposureTime: String? = null, val focalLength: Double? = null,
    )

    @Serializable
    data class Location(val latitude: Double? = null, val longitude: Double? = null, val city: String? = null, val country: String? = null)

    @Serializable
    data class Tag(val id: Id, val name: String)

    @Serializable
    data class AlbumRef(val id: Id, val title: String)

    val canEdit get() = role == "owner" || role == "editor"
}

@Serializable
data class TimelinePage(val items: List<MediaAsset>, val nextCursor: String? = null)

@Serializable
data class Album(
    val id: Id,
    val spaceId: Id,
    val title: String,
    val description: String? = null,
    val coverAssetId: Id? = null,
    val count: Int = 0,
    val firstAt: Time? = null,
    val lastAt: Time? = null,
    val sharedWithMe: Boolean? = null,
)

@Serializable
data class AlbumDetail(val id: Id, val spaceId: Id, val title: String, val description: String? = null, val items: List<MediaAsset> = emptyList())

/** Filters for the timeline, as on the iPhone. */
data class TimelineQuery(
    val favorites: Boolean = false,
    val archived: Boolean = false,
    val trashed: Boolean = false,
    val query: String? = null,
    val spaceId: UUID? = null,
    /** "photo" or "video". */
    val kind: String? = null,
    /** "City, Country" as places list it. */
    val place: String? = null,
    val tagId: UUID? = null,
    val personId: UUID? = null,
    val oldestFirst: Boolean = false,
)

enum class RenditionKind { Thumb, Preview, Poster, Video }

@Serializable
private data class PlaybackLink(val url: String)

/** Photos (CLOUD-4): the timeline, renditions, favorites, albums. */
suspend fun KeepboxClient.timeline(q: TimelineQuery = TimelineQuery(), cursor: String? = null, limit: Int = 200): TimelinePage =
    send(
        "GET", "/media/timeline",
        mapOf(
            "cursor" to cursor, "limit" to limit.toString(),
            "favorites" to "true".takeIf { q.favorites }, "archived" to "true".takeIf { q.archived }, "trashed" to "true".takeIf { q.trashed },
            "q" to q.query?.takeIf { it.isNotBlank() }, "spaceId" to q.spaceId?.lower, "kind" to q.kind,
            "order" to "oldest".takeIf { q.oldestFirst },
            "place" to q.place, "tagId" to q.tagId?.lower, "personId" to q.personId?.lower,
        ),
    )

/** The asset and its details: the API returns both in one object. */
suspend fun KeepboxClient.mediaAsset(id: UUID): Pair<MediaAsset, MediaAssetDetail> {
    val body = sendRaw(request("GET", "/media/assets/${id.lower}"))
    return KeepboxClient.decode<MediaAsset>(body) to KeepboxClient.decode<MediaAssetDetail>(body)
}

/** Where a rendition is, with its version, so it can be cached for good. */
fun KeepboxClient.renditionUrl(asset: MediaAsset, kind: RenditionKind): String {
    val version = when (kind) {
        RenditionKind.Thumb -> asset.renditions.thumb
        RenditionKind.Preview -> asset.renditions.preview
        RenditionKind.Poster -> asset.renditions.poster
        RenditionKind.Video -> asset.renditions.video
    }
    return url("/media/assets/${asset.id.lower}/rendition/${kind.name.lowercase()}", mapOf("v" to version)).toString()
}

/** The original as uploaded (full resolution). */
fun KeepboxClient.originalUrl(asset: MediaAsset): String = url("/media/assets/${asset.id.lower}/original").toString()

/**
 * A signed link to stream a video without the sign-in header (12 hours), so a
 * Cast device can play it too (the server checks access on every request).
 */
suspend fun KeepboxClient.playbackLink(asset: MediaAsset): String =
    send<PlaybackLink>("GET", "/media/assets/${asset.id.lower}/playback-link").url

suspend fun KeepboxClient.setFavorite(id: UUID, favorite: Boolean) =
    sendUnit(if (favorite) "PUT" else "DELETE", "/media/assets/${id.lower}/favorite")

/** To the library's trash (restorable for a while). */
suspend fun KeepboxClient.trashMedia(ids: List<UUID>) =
    sendUnit("POST", "/media/assets/trash", body = KeepboxClient.body("ids" to JsonArray(ids.map { JsonPrimitive(it.lower) })))

/** Out of the trash, back in the library. */
suspend fun KeepboxClient.restoreMedia(ids: List<UUID>) =
    sendUnit("POST", "/media/assets/restore", body = KeepboxClient.body("ids" to JsonArray(ids.map { JsonPrimitive(it.lower) })))

/** For good: trashed items only. */
suspend fun KeepboxClient.deleteMediaForever(ids: List<UUID>) =
    sendUnit("POST", "/media/assets/delete", body = KeepboxClient.body("ids" to JsonArray(ids.map { JsonPrimitive(it.lower) })))

suspend fun KeepboxClient.albums(): List<Album> = send("GET", "/media/albums")

suspend fun KeepboxClient.album(id: UUID): AlbumDetail = send("GET", "/media/albums/${id.lower}")
