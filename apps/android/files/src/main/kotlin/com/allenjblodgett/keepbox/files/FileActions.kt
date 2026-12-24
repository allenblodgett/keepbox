package com.allenjblodgett.keepbox.files

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.allenjblodgett.keepbox.core.FileNode
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.OfflineStore
import com.allenjblodgett.keepbox.core.Transfers
import com.allenjblodgett.keepbox.core.UploadQueue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

/** Opening, sharing and uploading files: the parts that talk to other apps. */
object FileActions {
    private fun app(context: Context) = context.applicationContext as KeepboxFiles

    /** A file of ours as a content URI other apps may read. */
    fun uri(context: Context, file: File): Uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)

    /**
     * A copy on this phone, as a content URI other apps may read. A file kept
     * offline opens from its kept copy (fetched again first when the server
     * has a newer version, if it can be reached); anything else comes from the
     * recently-opened cache, downloaded unless this version is already there.
     */
    suspend fun localCopy(
        context: Context,
        client: KeepboxClient,
        node: FileNode,
        offline: OfflineStore?,
        transfers: Transfers,
        progress: (Float) -> Unit = {},
    ): Uri = withContext(Dispatchers.IO) {
        fun fetch(kind: Transfers.Kind): suspend (java.io.OutputStream) -> Unit = { out ->
            download(client, transfers, kind, node, out) { done -> node.size?.takeIf { it > 0 }?.let { progress(done.toFloat() / it) } }
        }
        offline?.entry(node.id)?.let { entry ->
            val kept = offline.localFile(node.id)
            val file = if (kept == null || OfflineStore.isNewer(entry.node, node)) {
                // No connection: the copy we have is better than nothing.
                try { offline.store(node, fetch(Transfers.Kind.UpdatingOffline)) } catch (e: CancellationException) { throw e } catch (e: Exception) { kept ?: throw e }
            } else {
                kept
            }
            return@withContext uri(context, file)
        }
        uri(context, app(context).opened.get(node, fetch(Transfers.Kind.Opening)))
    }

    /** Downloads a file into the kept-offline copies. */
    suspend fun keepOffline(client: KeepboxClient, node: FileNode, offline: OfflineStore, transfers: Transfers, progress: (Float) -> Unit = {}) {
        offline.store(node) { out ->
            download(client, transfers, Transfers.Kind.KeepingOffline, node, out) { done -> node.size?.takeIf { it > 0 }?.let { progress(done.toFloat() / it) } }
        }
    }

    /** A file's contents from the server, shown on the Sync screen while it comes. */
    suspend fun download(
        client: KeepboxClient, transfers: Transfers, kind: Transfers.Kind, node: FileNode, out: java.io.OutputStream, progress: (Long) -> Unit = {},
    ) = transfers.track(node.name, kind, node.size, node.id) { bytes ->
        client.download(node.id, out) { done -> bytes(done); progress(done) }
    }

    /** Fetching for the kept-offline refreshes (OfflineStore.sync and checkAll). */
    fun offlineUpdates(client: KeepboxClient, transfers: Transfers): suspend (FileNode, java.io.OutputStream) -> Unit = { node, out ->
        download(client, transfers, Transfers.Kind.UpdatingOffline, node, out)
    }

    fun mimeType(node: FileNode): String =
        node.mimeType?.takeIf { it != "application/octet-stream" }
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(node.extension)
            ?: "application/octet-stream"

    /** Opens in whichever app handles this type; false when none does. */
    fun open(context: Context, uri: Uri, node: FileNode): Boolean {
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mimeType(node))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            context.startActivity(Intent.createChooser(intent, node.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }

    fun share(context: Context, uri: Uri, node: FileNode) {
        val intent = Intent(Intent.ACTION_SEND).setType(mimeType(node)).putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        context.startActivity(Intent.createChooser(intent, "Send a copy").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** A picked document's name and type. */
    private fun describe(context: Context, uri: Uri): Pair<String, String?> {
        var name = uri.lastPathSegment ?: "upload"
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0)?.let { name = it }
        }
        return name to context.contentResolver.getType(uri)
    }

    /**
     * Puts picked documents in the upload queue for a folder (null: the space's
     * top level); the queue copies each one off the main thread, then sends
     * three at a time. Same names get "name (1)". Returns how many were added.
     */
    fun upload(context: Context, queue: UploadQueue, uris: List<Uri>, spaceId: UUID, folderId: UUID?, folderName: String): Int {
        val resolver = context.applicationContext.contentResolver
        for (uri in uris) {
            val (name, type) = describe(context, uri)
            queue.add(name, type, spaceId, folderId, folderName) { file ->
                resolver.openInputStream(uri)!!.use { input -> file.outputStream().use { input.copyTo(it) } }
            }
        }
        return uris.size
    }
}
