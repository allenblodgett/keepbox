package com.allenjblodgett.keepbox.files

import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.graphics.Point
import android.os.CancellationSignal
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import com.allenjblodgett.keepbox.core.Account
import com.allenjblodgett.keepbox.core.FileNode
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.core.Space
import com.allenjblodgett.keepbox.core.Transfers
import com.allenjblodgett.keepbox.core.Uploader
import com.allenjblodgett.keepbox.core.lower
import com.allenjblodgett.keepbox.core.safeChild
import kotlinx.coroutines.runBlocking
import okhttp3.Request
import java.io.File
import java.io.FileNotFoundException
import java.util.UUID

/**
 * Keepbox in the system file picker (ADR-0044): one root per account; inside, the
 * account's spaces ("My files" first) and "Shared with me". Any app's Open or
 * Save dialog can browse, open and save, and create, rename and delete. The
 * Android counterpart of the iPhone's Files-app location.
 *
 * Document ids: "<account>/top", "<account>/shared", "<account>/space/<space>",
 * "<account>/node/<space>/<node>".
 */
class KeepboxDocumentsProvider : DocumentsProvider() {
    private val accounts get() = (context!!.applicationContext as KeepboxFiles).accounts
    private val authority get() = "${context!!.packageName}.documents"

    /** Writes finish (upload) on this thread after the writing app closes the file. */
    private val closeHandler by lazy { Handler(HandlerThread("keepbox-saves").apply { start() }.looper) }

    override fun onCreate() = true

    private sealed interface Doc {
        val account: Account
        data class Top(override val account: Account) : Doc
        data class Shared(override val account: Account) : Doc
        data class InSpace(override val account: Account, val spaceId: UUID) : Doc
        data class Node(override val account: Account, val spaceId: UUID, val nodeId: UUID) : Doc
    }

    private fun idOf(account: Account, rest: String) = "${account.id}/$rest"
    private fun idOf(account: Account, node: FileNode) = idOf(account, "node/${node.spaceId.lower}/${node.id.lower}")

    private fun parse(documentId: String): Doc {
        val parts = documentId.split('/')
        val account = accounts.accounts.value.firstOrNull { it.id == parts[0] } ?: throw FileNotFoundException("Signed out")
        return when (parts.getOrNull(1)) {
            "top" -> Doc.Top(account)
            "shared" -> Doc.Shared(account)
            "space" -> Doc.InSpace(account, UUID.fromString(parts[2]))
            "node" -> Doc.Node(account, UUID.fromString(parts[2]), UUID.fromString(parts[3]))
            else -> throw FileNotFoundException(documentId)
        }
    }

    private fun transfers(account: Account): Transfers = (context!!.applicationContext as KeepboxFiles).transfers(account)

    private fun client(account: Account): KeepboxClient = accounts.client(account) ?: throw FileNotFoundException("Signed out")

    /** Server calls from the system's binder threads (the picker shows progress meanwhile). */
    private fun <T> call(work: suspend () -> T): T = try {
        runBlocking { work() }
    } catch (e: KeepboxError.Http) {
        if (e.status == 404) throw FileNotFoundException(e.message) else throw IllegalStateException(e.message, e)
    } catch (e: KeepboxError) {
        throw IllegalStateException(e.message, e)
    }

    // ---- roots

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: arrayOf(
            Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_SUMMARY,
            Root.COLUMN_FLAGS, Root.COLUMN_ICON, Root.COLUMN_MIME_TYPES,
        ))
        for (account in accounts.accounts.value) {
            cursor.newRow()
                .add(Root.COLUMN_ROOT_ID, account.id)
                .add(Root.COLUMN_DOCUMENT_ID, idOf(account, "top"))
                .add(Root.COLUMN_TITLE, account.serverName)
                .add(Root.COLUMN_SUMMARY, account.email)
                .add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_IS_CHILD or Root.FLAG_SUPPORTS_SEARCH)
                .add(Root.COLUMN_ICON, R.mipmap.ic_launcher)
                .add(Root.COLUMN_MIME_TYPES, "*/*")
        }
        // The picker refreshes when accounts change.
        cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildRootsUri(authority))
        return cursor
    }

    // ---- documents

    private val defaultColumns = arrayOf(
        Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
        Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS,
    )

    private fun MatrixCursor.addFolder(id: String, name: String, writable: Boolean) {
        newRow().add(Document.COLUMN_DOCUMENT_ID, id).add(Document.COLUMN_DISPLAY_NAME, name)
            .add(Document.COLUMN_MIME_TYPE, Document.MIME_TYPE_DIR)
            .add(Document.COLUMN_FLAGS, if (writable) Document.FLAG_DIR_SUPPORTS_CREATE else 0)
    }

    private fun MatrixCursor.addNode(account: Account, node: FileNode, writable: Boolean = true) {
        val flags = when {
            !writable -> if (node.mayHaveThumbnail) Document.FLAG_SUPPORTS_THUMBNAIL else 0
            node.isFolder -> Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_SUPPORTS_RENAME or Document.FLAG_SUPPORTS_DELETE
            else -> Document.FLAG_SUPPORTS_WRITE or Document.FLAG_SUPPORTS_RENAME or Document.FLAG_SUPPORTS_DELETE or
                (if (node.mayHaveThumbnail) Document.FLAG_SUPPORTS_THUMBNAIL else 0)
        }
        newRow().add(Document.COLUMN_DOCUMENT_ID, idOf(account, node))
            .add(Document.COLUMN_DISPLAY_NAME, node.name)
            .add(Document.COLUMN_MIME_TYPE, if (node.isFolder) Document.MIME_TYPE_DIR else FileActions.mimeType(node))
            .add(Document.COLUMN_SIZE, node.size)
            .add(Document.COLUMN_LAST_MODIFIED, node.updatedAt.toEpochMilli())
            .add(Document.COLUMN_FLAGS, flags)
    }

    private fun spaceName(space: Space) = if (space.isPersonal) "My files" else space.name

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: defaultColumns)
        when (val doc = parse(documentId)) {
            is Doc.Top -> cursor.addFolder(documentId, doc.account.serverName, writable = false)
            is Doc.Shared -> cursor.addFolder(documentId, "Shared with me", writable = false)
            is Doc.InSpace -> {
                val space = call { client(doc.account).spaces() }.firstOrNull { it.id == doc.spaceId } ?: throw FileNotFoundException(documentId)
                cursor.addFolder(documentId, spaceName(space), space.canEdit)
            }
            is Doc.Node -> cursor.addNode(doc.account, call { client(doc.account).info(doc.nodeId) }.node)
        }
        return cursor
    }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
        val cursor = MatrixCursor(projection ?: defaultColumns)
        val doc = parse(parentDocumentId)
        val client = client(doc.account)
        when (doc) {
            is Doc.Top -> {
                call { client.spaces() }.sortedWith(compareBy<Space> { !it.isPersonal }.thenBy { it.name.lowercase() })
                    .forEach { cursor.addFolder(idOf(doc.account, "space/${it.id.lower}"), spaceName(it), it.canEdit) }
                cursor.addFolder(idOf(doc.account, "shared"), "Shared with me", writable = false)
            }
            is Doc.Shared -> call { client.sharedWithMe() }.forEach { cursor.addNode(doc.account, it) }
            is Doc.InSpace -> call { client.list(doc.spaceId, null) }.forEach { cursor.addNode(doc.account, it) }
            is Doc.Node -> call { client.list(doc.spaceId, doc.nodeId) }.forEach { cursor.addNode(doc.account, it) }
        }
        cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId))
        return cursor
    }

    override fun querySearchDocuments(rootId: String, query: String, projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: defaultColumns)
        val account = accounts.accounts.value.firstOrNull { it.id == rootId } ?: return cursor
        call { client(account).search(query) }.forEach { cursor.addNode(account, it) }
        return cursor
    }

    override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
        val parent = parse(parentDocumentId)
        val child = parse(documentId)
        if (parent.account.id != child.account.id) return false
        if (parent is Doc.Top) return true
        if (child !is Doc.Node) return false
        return when (parent) {
            is Doc.InSpace -> parent.spaceId == child.spaceId
            is Doc.Node -> call { client(child.account).info(child.nodeId) }.ancestors.any { it.id == parent.nodeId }
            else -> false
        }
    }

    // ---- contents

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        val doc = parse(documentId) as? Doc.Node ?: throw FileNotFoundException(documentId)
        val client = client(doc.account)
        val node = call { client.info(doc.nodeId) }.node
        // Per account (signing out removes them), under a name made safe, and trimmed as it grows.
        val app = context!!.applicationContext as KeepboxFiles
        val dir = File(app.documentsDir(doc.account), node.id.lower).apply { mkdirs() }
        val file = safeChild(dir, node.name, node.id.lower)
        app.trimDocuments(keep = file)
        // The current bytes (writers that only append or edit need them too; "w" alone truncates anyway).
        if (!mode.startsWith("w") || mode.contains("r") || mode.contains("a")) {
            // Shown on the Sync screen as "In another app".
            file.outputStream().use { out -> call { FileActions.download(client, transfers(doc.account), Transfers.Kind.InAnotherApp, node, out) } }
        }
        val access = ParcelFileDescriptor.parseMode(mode)
        if (mode == "r") return ParcelFileDescriptor.open(file, access)
        // Saved: the new contents become a new version once the app closes the file.
        return ParcelFileDescriptor.open(file, access, closeHandler) { error ->
            if (error == null) {
                runCatching {
                    call {
                        transfers(doc.account).track(node.name, Transfers.Kind.SavedFromAnotherApp, file.length(), node.id) { bytes ->
                            Uploader(client).upload(file, node.name, Uploader.Destination(node.spaceId, node.parentId),
                                FileActions.mimeType(node), Uploader.OnConflict.Version) { bytes((it * file.length()).toLong()) }
                        }
                    }
                    notifyChildren(doc.account, node.spaceId, node.parentId)
                }
            }
        }
    }

    override fun openDocumentThumbnail(documentId: String, sizeHint: Point?, signal: CancellationSignal?): AssetFileDescriptor {
        val doc = parse(documentId) as? Doc.Node ?: throw FileNotFoundException(documentId)
        val client = client(doc.account)
        val node = call { client.info(doc.nodeId) }.node
        val file = File((context!!.applicationContext as KeepboxFiles).providerThumbnailDir, "${node.id.lower}-${node.currentVersionId?.lower}.webp")
        if (!file.exists()) {
            file.parentFile!!.mkdirs()
            val request = Request.Builder().url(client.thumbnailUrl(node)).apply { client.authorization?.let { header("Authorization", it) } }.build()
            KeepboxClient.defaultHttp.newCall(request).execute().use { response ->
                if (!response.isSuccessful) throw FileNotFoundException("No thumbnail")
                file.outputStream().use { response.body.byteStream().copyTo(it) }
            }
        }
        val pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        return AssetFileDescriptor(pfd, 0, AssetFileDescriptor.UNKNOWN_LENGTH)
    }

    // ---- changes from other apps

    /** The folder a new item goes in: (space, folder or null for its top). */
    private fun place(doc: Doc): Pair<UUID, UUID?> = when (doc) {
        is Doc.InSpace -> doc.spaceId to null
        is Doc.Node -> doc.spaceId to doc.nodeId
        else -> throw UnsupportedOperationException("Put things inside My files, a team space, or a shared folder.")
    }

    override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
        val parent = parse(parentDocumentId)
        val client = client(parent.account)
        val (spaceId, folderId) = place(parent)
        val node = call {
            if (mimeType == Document.MIME_TYPE_DIR) {
                client.createFolder(displayName, spaceId, folderId)
            } else {
                // A new, empty file (with an extension for its type); the app writes it next.
                val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType)
                val name = if (ext != null && !displayName.contains('.')) "$displayName.$ext" else displayName
                val empty = File.createTempFile("new", null, context!!.cacheDir)
                try {
                    val id = Uploader(client).upload(empty, name, Uploader.Destination(spaceId, folderId), mimeType, Uploader.OnConflict.Rename)
                    client.info(id!!).node
                } finally {
                    empty.delete()
                }
            }
        }
        notifyChildren(parent.account, spaceId, folderId)
        return idOf(parent.account, node)
    }

    override fun renameDocument(documentId: String, displayName: String): String {
        val doc = parse(documentId) as? Doc.Node ?: throw UnsupportedOperationException("Keepbox’s own folders can’t be renamed")
        val node = call { client(doc.account).rename(doc.nodeId, displayName) }
        notifyChildren(doc.account, node.spaceId, node.parentId)
        return idOf(doc.account, node)
    }

    override fun deleteDocument(documentId: String) {
        val doc = parse(documentId) as? Doc.Node ?: throw UnsupportedOperationException("Keepbox’s own folders can’t be deleted")
        val node = call { client(doc.account).info(doc.nodeId) }.node
        // To Keepbox's trash, restorable on the web.
        call { client(doc.account).trash(doc.nodeId) }
        notifyChildren(doc.account, node.spaceId, node.parentId)
    }

    private fun notifyChildren(account: Account, spaceId: UUID, folderId: UUID?) {
        val parentId = folderId?.let { idOf(account, "node/${spaceId.lower}/${it.lower}") } ?: idOf(account, "space/${spaceId.lower}")
        context!!.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, parentId), null)
    }
}
