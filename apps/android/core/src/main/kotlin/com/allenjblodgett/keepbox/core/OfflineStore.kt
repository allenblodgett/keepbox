package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.time.Instant
import java.util.UUID

/**
 * Files kept on this phone for use without a connection ("Keep offline"), for
 * one account: `<root>/<file id>/<name>`. The root is in app storage, not the
 * cache, so the system never clears them. An index (index.json) keeps each
 * file's listing as it was when downloaded: that's how a newer version on the
 * server is noticed, and how the Offline screen can list them with no server.
 */
class OfflineStore(val root: File) {
    @Serializable
    data class Entry(val node: FileNode, val keptAt: Time)

    companion object {
        /**
         * Whether the server has different contents than the copy: the version
         * id when both have one (a rename doesn't change it), else the time.
         */
        fun isNewer(kept: FileNode, listed: FileNode): Boolean {
            val a = kept.currentVersionId
            val b = listed.currentVersionId
            return if (a != null && b != null) a != b else listed.updatedAt != kept.updatedAt
        }
    }

    private val indexFile = File(root, "index.json")
    private val lock = Any()
    private val downloads = Mutex()
    private val state = MutableStateFlow(load())

    /** What's kept, by file id (for the badges and the Offline screen). */
    val entries: StateFlow<Map<UUID, Entry>> = state.asStateFlow()

    fun entry(id: UUID): Entry? = state.value[id]
    fun isKept(id: UUID): Boolean = id in state.value

    /** Where a kept file's copy is. */
    fun file(entry: Entry): File = File(root, "${entry.node.id.lower}/${safeFileName(entry.node.name)}")

    /** The copy on this phone, when there is one. */
    fun localFile(id: UUID): File? = entry(id)?.let(::file)?.takeIf { it.exists() }

    /**
     * Downloads [node] with [fetch] and keeps it. An older copy is replaced
     * only once the new one is complete, so a failed download leaves it usable.
     */
    suspend fun store(node: FileNode, fetch: suspend (OutputStream) -> Unit): File = withContext(Dispatchers.IO) {
        val dir = File(root, node.id.lower).apply { mkdirs() }
        val part = File(dir, ".${UUID.randomUUID()}.part")
        try {
            part.outputStream().use { fetch(it) }
        } catch (e: Throwable) {
            part.delete()
            throw e
        }
        val target = File(dir, safeFileName(node.name))
        synchronized(lock) {
            // The old copy (maybe under an old name) goes; other downloads in progress stay.
            dir.listFiles()?.filter { it != part && !it.name.endsWith(".part") }?.forEach { it.delete() }
            if (!part.renameTo(target)) {
                part.delete()
                throw IOException("Couldn’t save ${node.name}")
            }
            val keptAt = state.value[node.id]?.keptAt ?: Instant.now()
            save(state.value + (node.id to Entry(node, keptAt)))
        }
        target
    }

    /** Same contents, new details (renamed, moved): the copy follows the new name. */
    fun updateDetails(node: FileNode) {
        synchronized(lock) {
            val old = state.value[node.id] ?: return
            val from = file(old)
            val next = old.copy(node = node)
            val to = file(next)
            if (from != to && from.exists()) from.renameTo(to)
            save(state.value + (node.id to next))
        }
    }

    fun remove(id: UUID) = synchronized(lock) {
        File(root, id.lower).deleteRecursively()
        save(state.value - id)
    }

    fun removeAll() = synchronized(lock) {
        state.value.keys.forEach { File(root, it.lower).deleteRecursively() }
        save(emptyMap())
    }

    /** Bytes the kept copies take. */
    fun bytes(): Long = state.value.values.sumOf { file(it).takeIf { f -> f.exists() }?.length() ?: 0L }

    /**
     * Brings kept copies up to date with what a listing shows: newer versions
     * are downloaded again, renames followed. A file that fails (no connection)
     * keeps its copy and is tried next time. Returns how many were downloaded.
     */
    suspend fun sync(listed: List<FileNode>, fetch: suspend (FileNode, OutputStream) -> Unit): Int {
        var fetched = 0
        for (node in listed) {
            if (node.isFolder || !isKept(node.id)) continue
            try {
                if (refresh(node, fetch)) fetched++
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Keep the copy we have.
            }
        }
        return fetched
    }

    /**
     * Asks the server about every kept file (on app start): [info] gives its
     * current listing, or null when it's gone for good (then the copy goes too).
     * Stops at the first failure: most likely there's no connection.
     */
    suspend fun checkAll(info: suspend (UUID) -> FileNode?, fetch: suspend (FileNode, OutputStream) -> Unit): Int {
        var fetched = 0
        for (id in state.value.keys.toList()) {
            val node = info(id)
            if (node == null) {
                remove(id)
                continue
            }
            if (refresh(node, fetch)) fetched++
        }
        return fetched
    }

    /** One file: downloaded again if newer (true), else its details updated. */
    private suspend fun refresh(node: FileNode, fetch: suspend (FileNode, OutputStream) -> Unit): Boolean =
        downloads.withLock {
            val kept = entry(node.id) ?: return false // removed meanwhile
            if (isNewer(kept.node, node) || localFile(node.id) == null) {
                store(node) { fetch(node, it) }
                true
            } else {
                if (kept.node != node) updateDetails(node)
                false
            }
        }

    private fun load(): Map<UUID, Entry> = runCatching {
        KeepboxJson.decodeFromString(ListSerializer(Entry.serializer()), indexFile.readText()).associateBy { it.node.id }
    }.getOrDefault(emptyMap())

    /** Written whole to a temporary file, then swapped in: a crash never leaves half an index. */
    private fun save(next: Map<UUID, Entry>) {
        state.value = next
        root.mkdirs()
        val temp = File(root, "index.json.tmp")
        temp.writeText(KeepboxJson.encodeToString(ListSerializer(Entry.serializer()), next.values.sortedBy { it.keptAt }))
        if (!temp.renameTo(indexFile)) {
            indexFile.delete()
            temp.renameTo(indexFile)
        }
    }
}
