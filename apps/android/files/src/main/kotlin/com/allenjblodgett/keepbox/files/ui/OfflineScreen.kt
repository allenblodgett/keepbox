package com.allenjblodgett.keepbox.files.ui

import android.widget.Toast
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.FileDownloadOff
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberSwipeToDismissBoxState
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.SingletonImageLoader
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.formatSize
import com.allenjblodgett.keepbox.core.OfflineStore
import com.allenjblodgett.keepbox.core.directoryBytes
import com.allenjblodgett.keepbox.files.FileActions
import com.allenjblodgett.keepbox.files.KeepboxFiles
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** What Keepbox Files keeps on this phone, in bytes. */
private data class Usage(val kept: Long, val opened: Long, val openedCount: Int, val thumbnails: Long) {
    val total get() = kept + opened + thumbnails
}

/**
 * Offline & storage: files kept offline (usable with no connection, so this
 * screen works without the server), and the caches with a Clear for each. The
 * Android counterpart of what iOS calls the app's "Documents & Data".
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OfflineScreen(client: KeepboxClient, offline: OfflineStore, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as KeepboxFiles
    val scope = rememberCoroutineScope()
    val kept by offline.entries.collectAsState()
    var usage by remember { mutableStateOf<Usage?>(null) }
    var generation by remember { mutableIntStateOf(0) } // something was cleared: measure again
    var removingAll by remember { mutableStateOf(false) }

    // Picker saves (the system file picker's copies) count as recently opened too.
    val documents = app.documentsRoot
    val providerThumbnails = app.providerThumbnailDir
    LaunchedEffect(generation, kept.size) {
        usage = withContext(Dispatchers.IO) {
            Usage(
                kept = directoryBytes(app.offlineRoot), // every account's
                opened = app.opened.bytes() + directoryBytes(documents),
                openedCount = app.opened.count() + documents.walkBottomUp().count { it.isFile },
                thumbnails = directoryBytes(app.thumbnailDir) + directoryBytes(providerThumbnails),
            )
        }
    }

    fun clear(work: () -> Unit) {
        scope.launch {
            withContext(Dispatchers.IO) { work() }
            generation++
        }
    }

    fun open(entry: OfflineStore.Entry) {
        val file = offline.file(entry)
        if (!file.exists()) {
            Toast.makeText(context, "The copy is missing. It downloads again next time the server can be reached.", Toast.LENGTH_LONG).show()
            return
        }
        if (!FileActions.open(context, FileActions.uri(context, file), entry.node)) {
            Toast.makeText(context, "No app here opens this kind of file.", Toast.LENGTH_LONG).show()
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Offline & storage") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
            )
        },
    ) { padding ->
        LazyColumn(Modifier.fillMaxSize().padding(padding).testTag("offlineList")) {
            item {
                Column(Modifier.fillMaxWidth().padding(16.dp)) {
                    Text(usage?.let { formatSize(it.total) } ?: "…", style = MaterialTheme.typography.headlineMedium, modifier = Modifier.testTag("storageTotal"))
                    Text("Used on this phone by Keepbox Files", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }

            item(key = "keptHeading") {
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 8.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Kept offline" + (usage?.let { " · ${formatSize(it.kept)}" } ?: ""), style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.primary)
                    if (kept.isNotEmpty()) TextButton(onClick = { removingAll = true }, modifier = Modifier.testTag("removeAllOffline")) { Text("Remove all") }
                }
            }
            val entries = kept.values.sortedBy { it.node.name.lowercase() }
            if (entries.isEmpty()) {
                item { Hint("Nothing yet. Choose Keep offline on a file (hold it for the menu) to open it without a connection.") }
            }
            items(entries, key = { it.node.id }) { entry ->
                KeptRow(client, entry, onOpen = { open(entry) }, onRemove = { offline.remove(entry.node.id) })
            }

            item { HorizontalDivider(Modifier.padding(top = 8.dp)) }
            item {
                CacheRow(
                    "Recently opened",
                    usage?.let { "${it.openedCount} file${if (it.openedCount == 1) "" else "s"} · ${formatSize(it.opened)}" },
                    "Kept so they open quickly next time. Up to 2 GB; the oldest go first.",
                    tag = "clearOpened",
                ) { clear { app.opened.clear(); documents.deleteRecursively() } }
            }
            item {
                CacheRow("Thumbnails", usage?.let { formatSize(it.thumbnails) }, "Previews in file lists. They load again as needed.", tag = "clearThumbnails") {
                    clear {
                        SingletonImageLoader.get(context).let { loader -> loader.diskCache?.clear(); loader.memoryCache?.clear() }
                        providerThumbnails.deleteRecursively()
                    }
                }
            }
        }
    }

    if (removingAll) {
        AlertDialog(
            onDismissRequest = { removingAll = false },
            title = { Text("Remove all offline copies?") },
            text = { Text("The files stay on your server. Only the copies on this phone are removed.") },
            confirmButton = {
                TextButton(onClick = { removingAll = false; clear { offline.removeAll() } }, modifier = Modifier.testTag("confirmRemoveAll")) { Text("Remove all") }
            },
            dismissButton = { TextButton(onClick = { removingAll = false }) { Text("Cancel") } },
        )
    }
}

/** A kept file: tap opens it; swipe it away or use ⋮ to remove the copy. */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun KeptRow(client: KeepboxClient, entry: OfflineStore.Entry, onOpen: () -> Unit, onRemove: () -> Unit) {
    val node = entry.node
    var menu by remember { mutableStateOf(false) }
    val swipe = rememberSwipeToDismissBoxState()
    SwipeToDismissBox(
        swipe,
        backgroundContent = {
            Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.errorContainer).padding(horizontal = 24.dp), contentAlignment = Alignment.CenterEnd) {
                Text("Remove", color = MaterialTheme.colorScheme.onErrorContainer)
            }
        },
        enableDismissFromStartToEnd = false,
        onDismiss = { onRemove() },
    ) {
        ListItem(
            headlineContent = { Text(node.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
            supportingContent = { Text(node.size?.let(::formatSize) ?: "", maxLines = 1) },
            leadingContent = { NodeIcon(client, node) },
            trailingContent = {
                Box {
                    IconButton(onClick = { menu = true }, modifier = Modifier.testTag("keptMenu-${node.name}")) { Icon(Icons.Filled.MoreVert, "More") }
                    DropdownMenu(menu, onDismissRequest = { menu = false }) {
                        DropdownMenuItem(text = { Text("Open") }, leadingIcon = { Icon(Icons.AutoMirrored.Filled.OpenInNew, null) }, onClick = { menu = false; onOpen() })
                        DropdownMenuItem(text = { Text("Remove offline copy") }, leadingIcon = { Icon(Icons.Filled.FileDownloadOff, null) },
                            onClick = { menu = false; onRemove() }, modifier = Modifier.testTag("removeKept"))
                    }
                }
            },
            modifier = Modifier.combinedClickable(onClick = onOpen, onLongClick = { menu = true }).testTag("kept-${node.name}"),
        )
    }
}

@Composable
private fun CacheRow(title: String, summary: String?, hint: String, tag: String, onClear: () -> Unit) {
    ListItem(
        headlineContent = { Text(title) },
        supportingContent = {
            Column {
                Text(summary ?: "…")
                Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        trailingContent = { TextButton(onClick = onClear, modifier = Modifier.testTag(tag)) { Text("Clear") } },
    )
}

@Composable
private fun Hint(text: String) {
    Text(text, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), color = MaterialTheme.colorScheme.onSurfaceVariant,
        style = MaterialTheme.typography.bodyMedium)
}
