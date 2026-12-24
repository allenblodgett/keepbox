package com.allenjblodgett.keepbox.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID

/** A place photos were taken, as the library groups them. */
@Serializable
data class Place(val city: String? = null, val country: String? = null, val count: Int = 0, val coverAssetId: Id) {
    val label get() = listOfNotNull(city, country).joinToString(", ")
}

@Serializable
data class MediaTag(val id: Id, val name: String, val count: Int = 0)

/** Face recognition for a library (CLOUD-44). */
@Serializable
data class FaceSettings(val allowed: Boolean, val enabled: Boolean, val canChange: Boolean, val scanned: Int = 0, val total: Int = 0)

@Serializable
data class Person(val id: Id, val name: String? = null, val hidden: Boolean = false, val faceCount: Int = 0, val photoCount: Int = 0, val coverFaceId: Id? = null)

@Serializable
data class Face(val id: Id, val box: Box, val personId: Id? = null, val personName: String? = null) {
    @Serializable
    data class Box(val x: Double, val y: Double, val w: Double, val h: Double)
}

@Serializable
private data class Created(val id: Id)

@Serializable
private data class Names(val names: List<String>)

@Serializable
private data class Named(val personId: Id)

private fun ids(list: List<UUID>) = JsonArray(list.map { JsonPrimitive(it.lower) })

/** A value that may be cleared: absent leaves it alone, null clears it. */
private fun nullable(value: String?): JsonElement = value?.let { JsonPrimitive(it) } ?: JsonNull

// ---- one asset ----

/** Title, description, rating (0–5) or archived; a field not given is left alone. */
suspend fun KeepboxClient.updateAsset(
    id: UUID, title: Optional<String?> = Optional.Absent, description: Optional<String?> = Optional.Absent,
    rating: Int? = null, archived: Boolean? = null,
) = sendUnit(
    "PATCH", "/media/assets/${id.lower}",
    body = KeepboxClient.body(
        "title" to (title as? Optional.Given)?.let { nullable(it.value) },
        "description" to (description as? Optional.Given)?.let { nullable(it.value) },
        "rating" to rating, "archived" to archived,
    ),
)

/** Either given (possibly null, to clear) or left alone. */
sealed interface Optional<out T> {
    data object Absent : Optional<Nothing>
    data class Given<T>(val value: T) : Optional<T>
}

suspend fun KeepboxClient.setTags(id: UUID, names: List<String>): List<String> =
    send<Names>("PUT", "/media/assets/${id.lower}/tags", body = KeepboxClient.body("names" to JsonArray(names.map { JsonPrimitive(it) }))).names

suspend fun KeepboxClient.tags(spaceId: UUID): List<MediaTag> = send("GET", "/media/tags", mapOf("spaceId" to spaceId.lower))

// ---- places ----

suspend fun KeepboxClient.places(spaceId: UUID? = null): List<Place> = send("GET", "/media/places", mapOf("spaceId" to spaceId?.lower))

// ---- albums ----

/** A new album in a library, optionally with photos already in it. */
suspend fun KeepboxClient.createAlbum(title: String, spaceId: UUID, assetIds: List<UUID> = emptyList()): UUID =
    send<Created>("POST", "/media/albums", body = KeepboxClient.body("title" to title, "spaceId" to spaceId, "assetIds" to ids(assetIds))).id

suspend fun KeepboxClient.addToAlbum(album: UUID, assets: List<UUID>) =
    sendUnit("POST", "/media/albums/${album.lower}/items", body = KeepboxClient.body("ids" to ids(assets)))

/** Out of the album only (the photos stay in the library). */
suspend fun KeepboxClient.removeFromAlbum(album: UUID, assets: List<UUID>) =
    sendUnit("POST", "/media/albums/${album.lower}/items/remove", body = KeepboxClient.body("ids" to ids(assets)))

suspend fun KeepboxClient.updateAlbum(id: UUID, title: String? = null, coverAssetId: UUID? = null) =
    sendUnit("PATCH", "/media/albums/${id.lower}", body = KeepboxClient.body("title" to title, "coverAssetId" to coverAssetId))

/** The album only: its photos stay in the library. */
suspend fun KeepboxClient.deleteAlbum(id: UUID) = sendUnit("DELETE", "/media/albums/${id.lower}")

// ---- people ----

suspend fun KeepboxClient.faceSettings(spaceId: UUID): FaceSettings = send("GET", "/media/faces/settings", mapOf("spaceId" to spaceId.lower))

suspend fun KeepboxClient.setFaceRecognition(spaceId: UUID, enabled: Boolean) =
    sendUnit("PUT", "/media/faces/settings", body = KeepboxClient.body("spaceId" to spaceId, "enabled" to enabled))

suspend fun KeepboxClient.people(spaceId: UUID, hidden: Boolean = false): List<Person> =
    send("GET", "/media/people", mapOf("spaceId" to spaceId.lower, "hidden" to "true".takeIf { hidden }))

suspend fun KeepboxClient.renamePerson(id: UUID, name: String) =
    sendUnit("PATCH", "/media/people/${id.lower}", body = KeepboxClient.body("name" to name))

suspend fun KeepboxClient.hidePerson(id: UUID, hidden: Boolean) =
    sendUnit("PATCH", "/media/people/${id.lower}", body = KeepboxClient.body("hidden" to hidden))

/** Who's in a photo. */
suspend fun KeepboxClient.faces(asset: UUID): List<Face> = send("GET", "/media/assets/${asset.lower}/faces")

/** A square crop of one face. */
fun KeepboxClient.faceCropUrl(face: UUID, size: Int = 160): String = url("/media/faces/${face.lower}/crop", mapOf("size" to size.toString())).toString()

/** Says who a face is, by name (an existing person with that name, or a new one). */
suspend fun KeepboxClient.nameFace(face: UUID, name: String): UUID =
    send<Named>("PUT", "/media/faces/${face.lower}/person", body = KeepboxClient.body("name" to name)).personId

/** A thumbnail for something known only by id (an album or place cover). */
fun KeepboxClient.thumbUrl(asset: UUID): String = url("/media/assets/${asset.lower}/rendition/thumb").toString()
