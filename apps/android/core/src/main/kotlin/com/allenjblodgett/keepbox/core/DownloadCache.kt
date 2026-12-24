package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.UUID

/**
 * Recently opened files, in the app's cache: `<root>/<file id>/<version>/<name>`.
 * Opening the same version again doesn't download it again. Only one version of
 * a file is kept (a newer one replaces it), and past [limit] the files used
 * longest ago go first, so the cache can't quietly grow to many gigabytes.
 */
class DownloadCache(val root: File, val limit: Long = DEFAULT_LIMIT) {
    companion object {
        /** 2 GB, counted the way sizes are shown (1000s). */
        const val DEFAULT_LIMIT = 2_000_000_000L
    }

    fun file(node: FileNode): File =
        File(root, "${node.id.lower}/${node.currentVersionId?.lower ?: "v"}/${safeFileName(node.name)}")

    /** The cached copy of this version, or one [fetch]ed now (then older versions go, and the cache is pruned). */
    suspend fun get(node: FileNode, fetch: suspend (OutputStream) -> Unit): File = withContext(Dispatchers.IO) {
        val file = file(node)
        if (file.exists()) {
            file.setLastModified(System.currentTimeMillis()) // used just now: pruned last
            return@withContext file
        }
        val versionDir = file.parentFile!!
        versionDir.mkdirs()
        val part = File(versionDir, ".${UUID.randomUUID()}.part")
        try {
            part.outputStream().use { fetch(it) }
        } catch (e: Throwable) {
            part.delete()
            throw e
        }
        // Complete: now the older versions of this file can go.
        versionDir.parentFile!!.listFiles()?.filter { it != versionDir }?.forEach { it.deleteRecursively() }
        if (!part.renameTo(file)) {
            part.delete()
            throw IOException("Couldn’t save ${node.name}")
        }
        prune(keep = file)
        file
    }

    /** Deletes the files used longest ago until the cache fits in [limit] (never [keep]). */
    fun prune(limit: Long = this.limit, keep: File? = null) = pruneLeastRecentlyUsed(root, limit, keep)

    fun bytes(): Long = directoryBytes(root)

    /** How many files (downloads in progress aren't counted). */
    fun count(): Int = root.walkBottomUp().count { it.isFile && !it.name.endsWith(".part") }

    fun clear() {
        root.deleteRecursively()
    }
}

/** Every file's size under [dir] (0 when it doesn't exist). */
fun directoryBytes(dir: File): Long = dir.walkBottomUp().filter { it.isFile }.sumOf { it.length() }

/**
 * Treats each folder directly in [root] as one cached item (a file and its
 * folder); deletes those used longest ago (newest file time inside) until the
 * total fits in [limit]. The item holding [keep] stays, even if it alone is
 * over the limit: it was just asked for.
 */
fun pruneLeastRecentlyUsed(root: File, limit: Long, keep: File? = null) {
    val items = root.listFiles()?.map { dir ->
        val files = dir.walkBottomUp().filter { it.isFile }.toList()
        Triple(dir, files.sumOf { it.length() }, files.maxOfOrNull { it.lastModified() } ?: 0L)
    } ?: return
    var total = items.sumOf { it.second }
    val kept = keep?.canonicalPath
    for ((dir, size, _) in items.sortedBy { it.third }) {
        if (total <= limit) break
        if (kept != null && kept.startsWith(dir.canonicalPath + File.separator)) continue
        dir.deleteRecursively()
        total -= size
    }
}

/** "340 MB": in 1000s, as the phone's own Storage settings count. */
fun formatSize(bytes: Long): String {
    if (bytes < 1000) return "$bytes B"
    val units = listOf("KB", "MB", "GB", "TB")
    var value = bytes / 1000.0
    var unit = 0
    while (value >= 1000 && unit < units.lastIndex) { value /= 1000; unit++ }
    return if (value >= 100) "%.0f %s".format(value, units[unit]) else "%.1f %s".format(value, units[unit])
}

/** The longest name kept, in UTF-8 bytes (most file systems allow 255). */
const val MAX_FILE_NAME_BYTES = 200

/**
 * A server-supplied name made safe as exactly one path segment: "/", "\\", NUL and
 * other control characters become "_", a name of only dots ("." or "..") gets a
 * "_" in front so it can't point at a folder above, and a very long name is
 * shortened (keeping its extension). Empty: [fallback], when given. Use it for
 * every server name that becomes part of a local path.
 */
fun safeFileName(name: String?, fallback: String? = null): String {
    var cleaned = (name ?: "").map { c -> if (c == '/' || c == '\\' || c.isISOControl()) '_' else c }.joinToString("").trim()
    if (cleaned.isEmpty() && fallback != null) return safeFileName(fallback)
    if (cleaned.all { it == '.' }) cleaned = "_$cleaned"
    if (cleaned.toByteArray(Charsets.UTF_8).size > MAX_FILE_NAME_BYTES) {
        val dot = cleaned.lastIndexOf('.')
        val ext = if (dot > 0 && cleaned.length - dot <= 21) cleaned.substring(dot) else ""
        var stem = cleaned.removeSuffix(ext)
        val budget = MAX_FILE_NAME_BYTES - ext.toByteArray(Charsets.UTF_8).size
        while (stem.toByteArray(Charsets.UTF_8).size > budget) stem = stem.dropLast(1)
        cleaned = stem + ext
    }
    return cleaned
}

/**
 * `dir/<safe name>`, checked to resolve directly inside [dir]: a name from the
 * server can never reach anything outside it.
 */
fun safeChild(dir: File, name: String?, fallback: String? = null): File {
    val child = File(dir, safeFileName(name, fallback))
    if (child.canonicalFile.parentFile != dir.canonicalFile) throw IOException("Unsafe file name")
    return child
}
