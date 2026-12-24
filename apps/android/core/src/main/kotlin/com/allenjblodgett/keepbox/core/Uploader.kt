package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID

/**
 * Uploads (CLOUD-19): small files in one request; larger ones in resumable
 * 8 MiB parts with checksums, so an interrupted upload continues where it stopped.
 */
class Uploader(private val client: KeepboxClient) {
    enum class OnConflict { Version, Rename, Fail }

    data class Destination(val spaceId: UUID, val parentId: UUID?, val target: String = "files")

    @Serializable
    private data class Put(val node: FileNode)

    @Serializable
    private data class Session(val id: Id, val size: Long, val chunkSize: Long, val receivedBytes: Long = 0, val nextPart: Int? = null)

    @Serializable
    private data class Completed(val nodeId: Id? = null, val assetId: Id? = null, val status: String? = null)

    /** Backup into a Photos library: added, already there (by content), or joined its photo as a sidecar (XMP, RAW+JPEG). */
    enum class MediaOutcome { Added, Duplicate, Sidecar }

    data class MediaResult(val assetId: UUID?, val outcome: MediaOutcome)

    companion object {
        /** One-request uploads up to this size. */
        const val SINGLE_REQUEST_LIMIT = 8L * 1024 * 1024
        private val octets = "application/octet-stream".toMediaType()

        fun sha256(file: File): String = file.inputStream().use { input ->
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(1 shl 20)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
            digest.digest().joinToString("") { "%02x".format(it) }
        }
    }

    /** Adds a photo or video straight into a Photos library (never through Files), as the iPhone's backup does. */
    suspend fun addToLibrary(file: File, name: String, spaceId: UUID, contentType: String?, progress: (Double) -> Unit = {}): MediaResult {
        val done = resumable(file, name, Destination(spaceId, null, "media"), contentType, "rename", progress)
        val outcome = when (done.status) { "duplicate" -> MediaOutcome.Duplicate; "sidecar" -> MediaOutcome.Sidecar; else -> MediaOutcome.Added }
        return MediaResult(done.assetId, outcome)
    }

    /** Uploads a file; [progress] gets the fraction sent (0…1). Returns the new node's (or asset's) id. */
    suspend fun upload(
        file: File,
        name: String,
        destination: Destination,
        contentType: String? = null,
        onConflict: OnConflict = OnConflict.Rename,
        progress: (Double) -> Unit = {},
    ): UUID? = withContext(Dispatchers.IO) {
        val conflict = onConflict.name.lowercase()
        if (file.length() <= SINGLE_REQUEST_LIMIT && destination.target == "files") {
            val request = client.request(
                "PUT", "/files/content",
                mapOf("name" to name, "spaceId" to destination.spaceId.lower, "parentId" to destination.parentId?.lower, "onConflict" to conflict),
                file.asRequestBody((contentType ?: "application/octet-stream").toMediaType()),
            )
            val put = KeepboxClient.decode<Put>(client.sendRaw(request))
            progress(1.0)
            return@withContext put.node.id
        }
        val done = resumable(file, name, destination, contentType, conflict, progress)
        done.nodeId ?: done.assetId
    }

    private suspend fun resumable(
        file: File, name: String, destination: Destination, contentType: String?, conflict: String, progress: (Double) -> Unit,
    ): Completed = withContext(Dispatchers.IO) {
        var session = client.send<Session>(
            "POST", "/uploads",
            body = KeepboxClient.body(
                "spaceId" to destination.spaceId, "parentId" to destination.parentId, "name" to name,
                "size" to file.length(), "sha256" to sha256(file), "contentType" to contentType,
                "onConflict" to conflict, "target" to destination.target, "fileModifiedAt" to file.lastModified(),
            ),
        )
        RandomAccessFile(file, "r").use { raf ->
            while (true) {
                val part = session.nextPart ?: break
                ensureActive()
                val offset = (part - 1) * session.chunkSize
                val chunk = ByteArray(minOf(session.chunkSize, session.size - offset).toInt())
                raf.seek(offset)
                raf.readFully(chunk)
                val hash = MessageDigest.getInstance("SHA-256").digest(chunk).joinToString("") { "%02x".format(it) }
                val request = client.request("PUT", "/uploads/${session.id.lower}/parts/$part", body = chunk.toRequestBody(octets))
                    .newBuilder().header("x-content-sha256", hash).build()
                session = KeepboxClient.decode(client.sendRaw(request))
                progress(if (session.size == 0L) 1.0 else session.receivedBytes.toDouble() / session.size)
            }
        }
        val done = client.send<Completed>("POST", "/uploads/${session.id.lower}/complete")
        progress(1.0)
        done
    }
}
