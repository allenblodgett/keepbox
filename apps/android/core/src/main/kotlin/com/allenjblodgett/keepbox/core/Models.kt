package com.allenjblodgett.keepbox.core

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import java.time.Instant
import java.util.UUID

/** The API's JSON: unknown fields ignored (servers add fields), nulls left out. */
val KeepboxJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
}

/** UUIDs as the API writes them (lower case). */
object UuidSerializer : KSerializer<UUID> {
    override val descriptor = PrimitiveSerialDescriptor("UUID", PrimitiveKind.STRING)
    override fun serialize(encoder: Encoder, value: UUID) = encoder.encodeString(value.toString())
    override fun deserialize(decoder: Decoder): UUID = UUID.fromString(decoder.decodeString())
}

/** ISO 8601 timestamps, with or without fractional seconds. */
object InstantSerializer : KSerializer<Instant> {
    override val descriptor = PrimitiveSerialDescriptor("Instant", PrimitiveKind.STRING)
    override fun serialize(encoder: Encoder, value: Instant) = encoder.encodeString(value.toString())
    override fun deserialize(decoder: Decoder): Instant = Instant.parse(decoder.decodeString())
}

typealias Id = @Serializable(UuidSerializer::class) UUID
typealias Time = @Serializable(InstantSerializer::class) Instant

/** What an installation says about itself (`/.well-known/cloud-configuration`). */
@Serializable
data class Discovery(
    val instanceId: Id,
    val name: String,
    val publicUrl: String,
    val apiBaseUrl: String,
    val apiVersions: List<String>,
    val serverVersion: String,
    val authMethods: List<String> = emptyList(),
    val clientLoginUrl: String? = null,
    val realtimeUrl: String? = null,
)

@Serializable
data class User(val id: Id, val email: String, val displayName: String, val isAdmin: Boolean = false)

@Serializable
data class Space(val id: Id, val name: String, val kind: String, val role: String) {
    val isPersonal get() = kind == "personal"
    val canEdit get() = role == "owner" || role == "editor"
}

/** A file or folder as listings describe it. */
@Serializable
data class FileNode(
    val id: Id,
    val spaceId: Id,
    val parentId: Id? = null,
    val kind: String,
    val name: String,
    val size: Long? = null,
    val mimeType: String? = null,
    val currentVersionId: Id? = null,
    val createdAt: Time,
    val updatedAt: Time,
    val trashedAt: Time? = null,
) {
    val isFolder get() = kind == "folder"
    val extension get() = name.substringAfterLast('.', "").lowercase()

    /** Whether the server may have a preview (it answers 404 when it can't make one). */
    val mayHaveThumbnail: Boolean
        get() {
            if (isFolder) return false
            val mime = mimeType ?: ""
            return extension in thumbnailExtensions || (mime.startsWith("image/") && mime != "image/svg+xml") ||
                mime.startsWith("video/") || mime == "application/pdf"
        }
}

/** Photos, video frames and document pages the server makes previews of (CLOUD-59), as on the iPhone. */
private val thumbnailExtensions = setOf(
    "jpg", "jpeg", "png", "gif", "webp", "avif", "tif", "tiff", "bmp", "heic", "heif",
    "3fr", "arw", "cr2", "cr3", "crw", "dng", "erf", "nef", "nrw", "orf", "pef", "raf", "raw", "rw2", "rwl", "sr2", "srf", "srw", "x3f",
    "mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp", "mts", "m2ts",
    "pdf", "doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "odg",
)

@Serializable
data class NodeInfo(val node: FileNode, val ancestors: List<Ancestor> = emptyList()) {
    @Serializable
    data class Ancestor(val id: Id, val name: String)
}

/** A node as the sync feed reports it (ADR-0042): the listing plus the content's SHA-256. */
@Serializable
data class SyncNode(
    val id: Id,
    val spaceId: Id,
    val parentId: Id? = null,
    val kind: String,
    val name: String,
    val size: Long? = null,
    val mimeType: String? = null,
    val currentVersionId: Id? = null,
    val createdAt: Time,
    val updatedAt: Time,
    val modifiedAt: Time,
    val sha256: String? = null,
) {
    val isFolder get() = kind == "folder"
}

/** A node's current state, or that it's gone (deleted, trashed, moved out, or no longer visible). */
@Serializable
data class SyncChange(val node: SyncNode? = null, val id: Id? = null, val deleted: Boolean = false)

@Serializable
data class SyncTreePage(val items: List<SyncNode>, val next: Id? = null, val cursor: String)

@Serializable
data class SyncChangesPage(val items: List<SyncChange>, val cursor: String, val more: Boolean)

/** Something that happened in your files or in what's shared with you. */
@Serializable
data class ActivityItem(
    val id: Id,
    val at: Time,
    val action: String,
    val actor: Actor,
    val item: Item,
    val parent: Parent? = null,
    val count: Int = 1,
) {
    @Serializable
    data class Actor(val kind: String, val id: Id? = null, val name: String? = null, val you: Boolean? = null)

    @Serializable
    data class Item(val id: Id, val kind: String, val name: String, val available: Boolean)

    @Serializable
    data class Parent(val id: Id, val name: String)
}

@Serializable
data class ActivityPage(val items: List<ActivityItem>, val nextCursor: String? = null)

@Serializable
data class AppNotification(
    val id: Id,
    val type: String,
    val text: String,
    val excerpt: String? = null,
    val link: String,
    val count: Int = 1,
    val createdAt: Time,
    val updatedAt: Time,
    val read: Boolean,
)

@Serializable
data class NotificationsPage(val items: List<AppNotification>, val unread: Int)

/** The API's spelling of an id. */
val UUID.lower: String get() = toString().lowercase()
