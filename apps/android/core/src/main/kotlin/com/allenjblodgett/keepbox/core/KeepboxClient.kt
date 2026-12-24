package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.io.OutputStream
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resumeWithException

/**
 * The Keepbox API (`/api/v1`) as one signed-in account, or anonymously. Bearer
 * tokens only: no cookies (those are the web app's). Errors arrive as
 * [KeepboxError] with the server's own wording.
 */
class KeepboxClient(
    val apiBaseUrl: String,
    private val token: String?,
    private val http: OkHttpClient = defaultHttp,
) {
    companion object {
        /** One shared client: no cookies; long transfers are cancelled by callers, not timed out. */
        val defaultHttp: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .addInterceptor { chain ->
                chain.proceed(chain.request().newBuilder().header("User-Agent", "Keepbox-Android/1 (core)").build())
            }
            .build()

        private val jsonType = "application/json".toMediaType()

        internal fun check(response: Response, body: String) {
            if (response.isSuccessful) return
            if (response.code == 401) throw KeepboxError.Unauthorized()
            val title = runCatching { KeepboxJson.parseToJsonElement(body).jsonObject["title"]?.jsonPrimitive?.content }.getOrNull()
            throw KeepboxError.Http(response.code, title ?: response.message.ifBlank { "Error ${response.code}" })
        }

        @PublishedApi
        internal inline fun <reified T> decode(body: String): T = decode(serializer(), body)

        @PublishedApi
        internal fun <T> decode(serializer: KSerializer<T>, body: String): T = try {
            KeepboxJson.decodeFromString(serializer, body)
        } catch (e: kotlinx.serialization.SerializationException) {
            throw KeepboxError.Decoding((e.message ?: "bad JSON").take(200))
        } catch (e: IllegalArgumentException) {
            throw KeepboxError.Decoding((e.message ?: "bad JSON").take(200))
        }

        /** Runs a call, suspending; network failures become [KeepboxError]. */
        internal suspend fun execute(http: OkHttpClient, request: Request): Response =
            suspendCancellableCoroutine { cont ->
                val call = http.newCall(request)
                cont.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onResponse(call: Call, response: Response) {
                        cont.resume(response) { _, _, _ -> response.close() }
                    }

                    override fun onFailure(call: Call, e: IOException) {
                        cont.resumeWithException(
                            when (e) {
                                is UnknownHostException, is ConnectException -> KeepboxError.Offline(e)
                                is SocketTimeoutException -> KeepboxError.Network("The server took too long to answer.", e)
                                else -> KeepboxError.Network(e.message ?: "The network failed.", e)
                            },
                        )
                    }
                })
            }

        /** A JSON object body, leaving out nulls (the API rejects them). */
        fun body(vararg pairs: Pair<String, Any?>): RequestBody {
            val map = pairs.filter { it.second != null }.associate { (k, v) ->
                k to when (v) {
                    is JsonElement -> v
                    is String -> kotlinx.serialization.json.JsonPrimitive(v)
                    is Number -> kotlinx.serialization.json.JsonPrimitive(v)
                    is Boolean -> kotlinx.serialization.json.JsonPrimitive(v)
                    is UUID -> kotlinx.serialization.json.JsonPrimitive(v.lower)
                    else -> JsonNull
                }
            }
            return JsonObject(map).toString().toRequestBody(jsonType)
        }
    }

    /** `path` like "/files"; null query values are left out. */
    fun url(path: String, query: Map<String, String?> = emptyMap()): HttpUrl {
        val base = apiBaseUrl.trimEnd('/').toHttpUrl()
        val builder = base.newBuilder()
        path.trim('/').split('/').filter { it.isNotEmpty() }.forEach { builder.addPathSegment(it) }
        query.entries.sortedBy { it.key }.forEach { (k, v) -> if (v != null) builder.addQueryParameter(k, v) }
        return builder.build()
    }

    fun request(method: String, path: String, query: Map<String, String?> = emptyMap(), body: RequestBody? = null): Request =
        Request.Builder()
            .url(url(path, query))
            .method(method, body ?: if (method == "POST" || method == "PUT" || method == "PATCH") ByteArray(0).toRequestBody() else null)
            .header("Accept", "application/json")
            .apply { if (token != null) header("Authorization", "Bearer $token") }
            .build()

    /** Sends and decodes the JSON answer. */
    suspend inline fun <reified T> send(method: String, path: String, query: Map<String, String?> = emptyMap(), body: RequestBody? = null): T =
        sendRaw(request(method, path, query, body)).let { decode(it) }

    /** Sends; for answers whose body doesn't matter. */
    suspend fun sendUnit(method: String, path: String, query: Map<String, String?> = emptyMap(), body: RequestBody? = null) {
        sendRaw(request(method, path, query, body))
    }

    /** Sends a request and returns its body, checked. */
    suspend fun sendRaw(request: Request): String = withContext(Dispatchers.IO) {
        execute(http, request).use { response ->
            val text = response.body.string()
            check(response, text)
            text
        }
    }

    // ---- files (ADR-0015)

    @Serializable
    private data class SessionResponse(val user: User)

    suspend fun me(): User = send<SessionResponse>("GET", "/auth/session").user

    suspend fun spaces(): List<Space> = send("GET", "/spaces")

    /** A folder's contents (null: the top of the space). Folders first, then by name. */
    suspend fun list(spaceId: UUID, folderId: UUID?): List<FileNode> =
        send("GET", "/files", mapOf("spaceId" to spaceId.lower, "parentId" to folderId?.lower))

    suspend fun sharedWithMe(): List<FileNode> = send("GET", "/files/shared")

    suspend fun search(query: String, limit: Int = 50): List<FileNode> =
        send("GET", "/files/search", mapOf("q" to query, "limit" to limit.toString()))

    suspend fun info(id: UUID): NodeInfo = send("GET", "/files/${id.lower}")

    suspend fun createFolder(name: String, spaceId: UUID, parentId: UUID?): FileNode =
        send("POST", "/files/folders", body = body("name" to name, "spaceId" to spaceId, "parentId" to parentId))

    suspend fun rename(id: UUID, name: String): FileNode = send("PATCH", "/files/${id.lower}", body = body("name" to name))

    /** To another folder in the same space (null: the top). The API needs the key present, even when null. */
    suspend fun move(id: UUID, parentId: UUID?): FileNode =
        send("PATCH", "/files/${id.lower}", body = JsonObject(mapOf("parentId" to (parentId?.let { kotlinx.serialization.json.JsonPrimitive(it.lower) } ?: JsonNull))).toString().toRequestBody(jsonType))

    /** Recoverable from the trash. */
    suspend fun trash(id: UUID) = sendUnit("POST", "/files/${id.lower}/trash")

    /** What's in a space's trash (kept 30 days). */
    suspend fun trashed(spaceId: UUID): List<FileNode> = send("GET", "/files/trash", mapOf("spaceId" to spaceId.lower))

    /** Out of the trash, back where it was. */
    suspend fun restore(id: UUID): FileNode = send("POST", "/files/${id.lower}/restore")

    /** For good: trashed items only, and only a space's owners may. */
    suspend fun deleteForever(id: UUID) = sendUnit("DELETE", "/files/${id.lower}")

    /** Where the current version is, for streaming and image loading (with [authorization]). */
    fun contentUrl(id: UUID): String = url("/files/${id.lower}/content").toString()

    /** A server-made preview (photos, video frames, document pages); the version makes caches fresh. */
    fun thumbnailUrl(node: FileNode): String =
        url("/files/${node.id.lower}/thumbnail", mapOf("v" to node.currentVersionId?.lower)).toString()

    /** The header that goes with [contentUrl] and [thumbnailUrl]. */
    val authorization: String? get() = token?.let { "Bearer $it" }

    /** The current version's bytes into [out]; [progress] gets bytes so far. */
    suspend fun download(id: UUID, out: OutputStream, progress: (Long) -> Unit = {}) = withContext(Dispatchers.IO) {
        execute(http, request("GET", "/files/${id.lower}/content")).use { response ->
            if (!response.isSuccessful) check(response, response.body.string())
            response.body.byteStream().use { input ->
                val buffer = ByteArray(1 shl 16)
                var total = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    out.write(buffer, 0, read)
                    total += read
                    progress(total)
                }
            }
        }
    }

    // ---- sync feed (ADR-0042)

    suspend fun syncTree(spaceId: UUID, rootId: UUID? = null, after: UUID? = null, limit: Int = 1000): SyncTreePage =
        send("GET", "/files/sync/tree", mapOf("spaceId" to spaceId.lower, "rootId" to rootId?.lower, "after" to after?.lower, "limit" to limit.toString()))

    /** What changed since [cursor]. A 410 means the cursor is too old: list the tree again. */
    suspend fun syncChanges(spaceId: UUID, rootId: UUID?, cursor: String, limit: Int = 1000): SyncChangesPage =
        send("GET", "/files/sync/changes", mapOf("spaceId" to spaceId.lower, "rootId" to rootId?.lower, "cursor" to cursor, "limit" to limit.toString()))

    // ---- activity and notifications

    /** [who]: all, me or others. [kind]: all, changes, sharing or comments. */
    suspend fun activity(who: String = "all", kind: String = "all", limit: Int = 30): ActivityPage =
        send("GET", "/activity", mapOf("who" to who, "kind" to kind, "limit" to limit.toString()))

    suspend fun notifications(limit: Int = 30): NotificationsPage = send("GET", "/notifications", mapOf("limit" to limit.toString()))
}
