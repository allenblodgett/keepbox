package com.allenjblodgett.keepbox.files.ui

import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.DownloadForOffline
import androidx.compose.material.icons.filled.FileDownloadOff
import androidx.compose.material.icons.filled.OfflinePin
import androidx.compose.material.icons.filled.DriveFileRenameOutline
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.FolderShared
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PictureAsPdf
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import com.allenjblodgett.keepbox.core.FileNode
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.core.OfflineStore
import com.allenjblodgett.keepbox.core.formatSize
import com.allenjblodgett.keepbox.core.Space
import com.allenjblodgett.keepbox.core.Transfers
import com.allenjblodgett.keepbox.core.UploadQueue
import com.allenjblodgett.keepbox.files.FileActions
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date
import java.util.UUID

/** The top level: your spaces, and what's shared with you. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SpacesScreen(
    client: KeepboxClient,
    title: String,
    accountMenu: @Composable () -> Unit,
    onOpenSpace: (Space) -> Unit,
    onOpenShared: () -> Unit,
    onOpenTrash: () -> Unit,
    onOpenOffline: () -> Unit,
    onSearch: () -> Unit,
    onSignedOut: () -> Unit,
    syncButton: @Composable () -> Unit = {},
) {
    var spaces by remember { mutableStateOf<List<Space>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    suspend fun load() {
        try {
            spaces = client.spaces().sortedWith(compareBy<Space> { !it.isPersonal }.thenBy { it.name.lowercase() })
            error = null
        } catch (_: KeepboxError.Unauthorized) {
            onSignedOut()
        } catch (e: Exception) {
            error = e.message
        }
    }
    LaunchedEffect(client) { load() }

    Scaffold(topBar = {
        TopAppBar(title = { Text(title) }, actions = {
            IconButton(onClick = onSearch, modifier = Modifier.testTag("search")) { Icon(Icons.Filled.Search, "Search") }
            syncButton()
            accountMenu()
        })
    }) { padding ->
        PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; load(); refreshing = false } }, Modifier.padding(padding)) {
            LazyColumn(Modifier.fillMaxSize()) {
                items(spaces ?: emptyList(), key = { it.id }) { space ->
                    ListItem(
                        headlineContent = { Text(if (space.isPersonal) "My files" else space.name) },
                        supportingContent = { if (!space.isPersonal) Text(space.role.replaceFirstChar { it.uppercase() }) },
                        leadingContent = { Icon(if (space.isPersonal) Icons.Filled.Person else Icons.Filled.Groups, null, tint = MaterialTheme.colorScheme.primary) },
                        modifier = Modifier.combinedClickable(onClick = { onOpenSpace(space) }).testTag("space-${space.name}"),
                    )
                }
                if (spaces != null) {
                    item {
                        ListItem(
                            headlineContent = { Text("Shared with me") },
                            leadingContent = { Icon(Icons.Filled.FolderShared, null, tint = MaterialTheme.colorScheme.primary) },
                            modifier = Modifier.combinedClickable(onClick = onOpenShared),
                        )
                    }
                    item {
                        ListItem(
                            headlineContent = { Text("Trash") },
                            leadingContent = { Icon(Icons.Filled.Delete, null, tint = MaterialTheme.colorScheme.primary) },
                            modifier = Modifier.combinedClickable(onClick = onOpenTrash).testTag("trash"),
                        )
                    }
                }
                // Also when the server can't be reached: kept files are usable without it.
                if (spaces != null || error != null) {
                    item {
                        ListItem(
                            headlineContent = { Text("Offline & storage") },
                            leadingContent = { Icon(Icons.Filled.OfflinePin, null, tint = MaterialTheme.colorScheme.primary) },
                            modifier = Modifier.combinedClickable(onClick = onOpenOffline).testTag("offlineStorage"),
                        )
                    }
                }
                error?.let { item { Message(it) } }
            }
        }
    }
}

/** A folder (or a space's top level, or Shared with me, or search results). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FolderScreen(
    client: KeepboxClient,
    title: String,
    spaceId: UUID?,
    folderId: UUID?,
    canEdit: Boolean,
    offline: OfflineStore,
    onOpenFolder: (FileNode) -> Unit,
    onBack: () -> Unit,
    onSignedOut: () -> Unit,
    loadItems: (suspend () -> List<FileNode>)? = null,
    uploads: UploadQueue? = null,
    transfers: Transfers? = null,
    onOpenSync: (() -> Unit)? = null,
) {
    // Downloads show on the Sync screen through this (a screen given none keeps its own, unseen).
    val log = transfers ?: remember { Transfers() }
    val context = LocalContext.current
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var items by remember { mutableStateOf<List<FileNode>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf<String?>(null) }
    var progress by remember { mutableStateOf<Float?>(null) }
    var newFolder by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf<FileNode?>(null) }
    var trashing by remember { mutableStateOf<FileNode?>(null) }
    var addMenu by remember { mutableStateOf(false) }
    val kept by offline.entries.collectAsState()

    suspend fun load() {
        try {
            val listed = loadItems?.invoke() ?: client.list(spaceId!!, folderId)
            items = listed
            error = null
            // Kept files that changed on the server are fetched again, quietly, in the background.
            if (listed.any { offline.isKept(it.id) }) scope.launch {
                runCatching { offline.sync(listed, FileActions.offlineUpdates(client, log)) }
            }
        } catch (_: KeepboxError.Unauthorized) {
            onSignedOut()
        } catch (e: Exception) {
            error = e.message
        }
    }
    LaunchedEffect(client, spaceId, folderId) { load() }
    // An upload finished into this folder: show it.
    LaunchedEffect(uploads, spaceId, folderId) {
        if (uploads != null && loadItems == null) uploads.changed.collect { if (it.spaceId == spaceId && it.folderId == folderId) load() }
    }

    fun act(label: String, work: suspend () -> Unit) {
        scope.launch {
            busy = label
            try {
                work()
                load()
            } catch (e: Exception) {
                Toast.makeText(context, e.message, Toast.LENGTH_LONG).show()
            } finally {
                busy = null
                progress = null
            }
        }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        // Uploads go to the queue (they carry on after leaving the folder); the Sync screen shows them.
        if (uris.isNotEmpty() && spaceId != null && uploads != null) {
            val count = FileActions.upload(context, uploads, uris, spaceId, folderId, title)
            scope.launch {
                val shown = snackbar.showSnackbar(
                    if (count == 1) "Uploading 1 file" else "Uploading $count files",
                    actionLabel = if (onOpenSync != null) "View" else null,
                    duration = SnackbarDuration.Short,
                )
                if (shown == SnackbarResult.ActionPerformed) onOpenSync?.invoke()
            }
        }
    }

    fun open(node: FileNode) {
        if (node.isFolder) return onOpenFolder(node)
        act("Opening ${node.name}…") {
            val uri = FileActions.localCopy(context, client, node, offline, log) { progress = it }
            if (!FileActions.open(context, uri, node)) Toast.makeText(context, "No app here opens this kind of file.", Toast.LENGTH_LONG).show()
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
                actions = { if (uploads != null && transfers != null && onOpenSync != null) SyncButton(uploads, transfers, onOpenSync) },
            )
        },
        snackbarHost = { SnackbarHost(snackbar) },
        floatingActionButton = {
            if (canEdit && spaceId != null) {
                Box {
                    FloatingActionButton(onClick = { addMenu = true }, modifier = Modifier.testTag("add")) { Icon(Icons.Filled.Add, "Add") }
                    DropdownMenu(addMenu, onDismissRequest = { addMenu = false }) {
                        if (uploads != null) DropdownMenuItem(text = { Text("Upload files") }, leadingIcon = { Icon(Icons.Filled.UploadFile, null) },
                            onClick = { addMenu = false; picker.launch(arrayOf("*/*")) }, modifier = Modifier.testTag("uploadFiles"))
                        DropdownMenuItem(text = { Text("New folder") }, leadingIcon = { Icon(Icons.Filled.CreateNewFolder, null) },
                            onClick = { addMenu = false; newFolder = true }, modifier = Modifier.testTag("newFolder"))
                    }
                }
            }
        },
    ) { padding ->
        Column(Modifier.padding(padding)) {
            busy?.let {
                if (progress != null) LinearProgressIndicator(progress = { progress!! }, Modifier.fillMaxWidth()) else LinearProgressIndicator(Modifier.fillMaxWidth())
                Text(it, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), style = MaterialTheme.typography.bodySmall)
            }
            PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; load(); refreshing = false } }) {
                LazyColumn(Modifier.fillMaxSize()) {
                    if (items?.isEmpty() == true) item { Message(if (loadItems != null) "Nothing here." else "This folder is empty.") }
                    items(items ?: emptyList(), key = { it.id }) { node ->
                        NodeRow(
                            client, node,
                            onOpen = { open(node) },
                            onShare = if (node.isFolder) null else { { act("Preparing ${node.name}…") { FileActions.share(context, FileActions.localCopy(context, client, node, offline, log) { progress = it }, node) } } },
                            kept = node.id in kept,
                            onKeepOffline = if (node.isFolder) null else { keep ->
                                if (keep) {
                                    act("Downloading ${node.name}…") { FileActions.keepOffline(client, node, offline, log) { progress = it } }
                                } else {
                                    offline.remove(node.id)
                                }
                            },
                            onRename = if (canEdit) { { renaming = node } } else null,
                            onTrash = if (canEdit) { { trashing = node } } else null,
                        )
                    }
                    error?.let { item { Message(it) } }
                }
            }
        }
    }

    if (newFolder) NameDialog("New folder", "", "Create", onDismiss = { newFolder = false }) { name ->
        newFolder = false
        act("Creating $name…") { client.createFolder(name, spaceId!!, folderId) }
    }
    renaming?.let { node ->
        NameDialog("Rename", node.name, "Rename", onDismiss = { renaming = null }) { name ->
            renaming = null
            if (name != node.name) act("Renaming…") { client.rename(node.id, name) }
        }
    }
    trashing?.let { node ->
        AlertDialog(
            onDismissRequest = { trashing = null },
            title = { Text("Delete “${node.name}”?") },
            text = { Text("It goes to Trash, where you can restore it for 30 days.") },
            confirmButton = { TextButton(onClick = { trashing = null; act("Deleting…") { client.trash(node.id) } }) { Text("Delete") } },
            dismissButton = { TextButton(onClick = { trashing = null }) { Text("Cancel") } },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun NodeRow(
    client: KeepboxClient,
    node: FileNode,
    onOpen: () -> Unit,
    onShare: (() -> Unit)?,
    onRename: (() -> Unit)?,
    onTrash: (() -> Unit)?,
    kept: Boolean = false,
    onKeepOffline: ((Boolean) -> Unit)? = null,
) {
    var menu by remember { mutableStateOf(false) }
    Box {
        ListItem(
            headlineContent = { Text(node.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
            supportingContent = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    // Kept offline: a small badge, as the iPhone's Files app shows downloaded items.
                    if (kept) Icon(Icons.Filled.OfflinePin, "Kept offline", Modifier.padding(end = 4.dp).size(14.dp).testTag("keptBadge-${node.name}"),
                        tint = MaterialTheme.colorScheme.primary)
                    Text(details(node), maxLines = 1)
                }
            },
            leadingContent = { NodeIcon(client, node) },
            modifier = Modifier.combinedClickable(onClick = onOpen, onLongClick = { menu = true }).testTag("node-${node.name}"),
        )
        DropdownMenu(menu, onDismissRequest = { menu = false }) {
            onShare?.let { DropdownMenuItem(text = { Text("Send a copy") }, leadingIcon = { Icon(Icons.Filled.Share, null) }, onClick = { menu = false; it() }) }
            onKeepOffline?.let {
                DropdownMenuItem(
                    text = { Text(if (kept) "Remove offline copy" else "Keep offline") },
                    leadingIcon = { Icon(if (kept) Icons.Filled.FileDownloadOff else Icons.Filled.DownloadForOffline, null) },
                    onClick = { menu = false; it(!kept) },
                    modifier = Modifier.testTag(if (kept) "removeOffline" else "keepOffline"),
                )
            }
            onRename?.let { DropdownMenuItem(text = { Text("Rename") }, leadingIcon = { Icon(Icons.Filled.DriveFileRenameOutline, null) }, onClick = { menu = false; it() }) }
            onTrash?.let { DropdownMenuItem(text = { Text("Delete") }, leadingIcon = { Icon(Icons.Filled.Delete, null) }, onClick = { menu = false; it() }) }
        }
    }
}

@Composable
internal fun NodeIcon(client: KeepboxClient, node: FileNode) {
    val fallback = typeIcon(node)
    if (node.mayHaveThumbnail) {
        val context = LocalContext.current
        AsyncImage(
            model = ImageRequest.Builder(context)
                .data(client.thumbnailUrl(node))
                .httpHeaders(NetworkHeaders.Builder().apply { client.authorization?.let { set("Authorization", it) } }.build())
                .build(),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier.size(44.dp).clip(RoundedCornerShape(8.dp)).background(MaterialTheme.colorScheme.surfaceVariant),
        )
    } else {
        Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) {
            Icon(fallback, null, Modifier.size(32.dp), tint = if (node.isFolder) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

private fun typeIcon(node: FileNode): ImageVector = when {
    node.isFolder -> Icons.Filled.Folder
    node.mimeType?.startsWith("image/") == true -> Icons.Filled.Image
    node.mimeType?.startsWith("video/") == true -> Icons.Filled.Movie
    node.extension == "pdf" -> Icons.Filled.PictureAsPdf
    else -> Icons.Filled.Description
}

private fun details(node: FileNode): String {
    val date = DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date.from(node.updatedAt))
    if (node.isFolder) return date
    val size = node.size ?: return date
    return "${formatSize(size)} · $date"
}

@Composable
internal fun Message(text: String) {
    Text(text, Modifier.fillMaxWidth().padding(32.dp), color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = androidx.compose.ui.text.style.TextAlign.Center)
}

@Composable
fun NameDialog(title: String, initial: String, confirm: String, onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var name by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { OutlinedTextField(name, { name = it }, singleLine = true, label = { Text("Name") }, modifier = Modifier.testTag("nameField")) },
        confirmButton = { TextButton(onClick = { onConfirm(name.trim()) }, enabled = name.isNotBlank(), modifier = Modifier.testTag("confirmName")) { Text(confirm) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/** Search everywhere you can see (as you type, after a pause). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SearchScreen(client: KeepboxClient, offline: OfflineStore, transfers: Transfers, onOpenFolder: (FileNode) -> Unit, onBack: () -> Unit, onSignedOut: () -> Unit) {
    var query by remember { mutableStateOf("") }
    var generation by remember { mutableIntStateOf(0) }
    Column {
        TopAppBar(
            title = {
                OutlinedTextField(query, { query = it; generation++ }, singleLine = true, placeholder = { Text("Search files") },
                    modifier = Modifier.fillMaxWidth().padding(end = 8.dp).testTag("searchField"))
            },
            navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
        )
        if (query.isNotBlank()) {
            key(generation) {
                FolderScreen(
                    client, "Results", null, null, canEdit = false, offline = offline, onOpenFolder = onOpenFolder, onBack = onBack, onSignedOut = onSignedOut,
                    transfers = transfers,
                    loadItems = { kotlinx.coroutines.delay(300); client.search(query.trim()) },
                )
            }
        } else {
            Row(Modifier.fillMaxWidth().padding(32.dp), horizontalArrangement = Arrangement.Center) {
                Text("Find files and folders by name.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
    Spacer(Modifier)
}

@Composable
private fun key(value: Int, content: @Composable () -> Unit) = androidx.compose.runtime.key(value) { content() }
