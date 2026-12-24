package com.allenjblodgett.keepbox.files.ui

import android.text.format.DateUtils
import android.widget.Toast
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.DeleteForever
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.allenjblodgett.keepbox.core.FileNode
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.formatSize
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.core.Space
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant

/**
 * What you've deleted, per space (as on the iPhone): restore it, or delete it
 * for good (a space's owners only). The server keeps trashed items 30 days.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TrashScreen(client: KeepboxClient, onBack: () -> Unit, onSignedOut: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var groups by remember { mutableStateOf<List<Pair<Space, List<FileNode>>>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf<String?>(null) }
    var deleting by remember { mutableStateOf<FileNode?>(null) }

    suspend fun load() {
        try {
            // Only spaces you can change things in have a trash you can act on.
            val spaces = client.spaces().filter { it.isPersonal || it.canEdit }
                .sortedWith(compareBy<Space> { !it.isPersonal }.thenBy { it.name.lowercase() })
            groups = spaces.map { space -> space to client.trashed(space.id).sortedByDescending { it.trashedAt ?: Instant.MIN } }
            error = null
        } catch (_: KeepboxError.Unauthorized) {
            onSignedOut()
        } catch (e: Exception) {
            error = e.message
        }
    }
    LaunchedEffect(client) { load() }

    fun act(label: String, work: suspend () -> Unit) {
        scope.launch {
            busy = label
            try {
                work()
            } catch (e: Exception) {
                Toast.makeText(context, e.message, Toast.LENGTH_LONG).show()
            } finally {
                load()
                busy = null
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Trash") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } },
                actions = {
                    IconButton(onClick = { act("Refreshing…") {} }, enabled = busy == null, modifier = Modifier.testTag("refresh")) {
                        Icon(Icons.Filled.Refresh, "Refresh")
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.padding(padding)) {
            busy?.let {
                LinearProgressIndicator(Modifier.fillMaxWidth())
                Text(it, Modifier.padding(horizontal = 16.dp, vertical = 6.dp), style = MaterialTheme.typography.bodySmall)
            }
            PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; load(); refreshing = false } }) {
                LazyColumn(Modifier.fillMaxSize().testTag("trashList")) {
                    val shown = groups.orEmpty().filter { it.second.isNotEmpty() }
                    if (groups != null && shown.isEmpty() && error == null) {
                        item { Message("Trash is empty. Items you delete stay here for 30 days.") }
                    }
                    shown.forEach { (space, nodes) ->
                        // Headings only when there's more than one space to tell apart.
                        if (groups.orEmpty().size > 1) {
                            item(key = "space-${space.id}") {
                                Text(
                                    if (space.isPersonal) "My files" else space.name,
                                    Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
                                    style = MaterialTheme.typography.titleSmall,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }
                        items(nodes, key = { it.id }) { node ->
                            TrashRow(
                                client, node,
                                onRestore = { act("Restoring ${node.name}…") { client.restore(node.id) } },
                                // The server lets only a space's owners delete for good.
                                onDelete = if (space.role == "owner") { { deleting = node } } else null,
                            )
                        }
                    }
                    error?.let { item { Message(it) } }
                }
            }
        }
    }

    deleting?.let { node ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete “${node.name}” for good?") },
            text = { Text("This can’t be undone.") },
            confirmButton = {
                TextButton(onClick = { deleting = null; act("Deleting ${node.name}…") { client.deleteForever(node.id) } }, modifier = Modifier.testTag("confirmDeleteForever")) {
                    Text("Delete forever")
                }
            },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
}

/** A trashed item: tap (or the ⋮) for Restore and Delete forever. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TrashRow(client: KeepboxClient, node: FileNode, onRestore: () -> Unit, onDelete: (() -> Unit)?) {
    var menu by remember { mutableStateOf(false) }
    ListItem(
        headlineContent = { Text(node.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
        supportingContent = { Text(trashedDetails(node), maxLines = 1) },
        leadingContent = { NodeIcon(client, node) },
        trailingContent = {
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.testTag("trashMenu-${node.name}")) { Icon(Icons.Filled.MoreVert, "More") }
                DropdownMenu(menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Restore") }, leadingIcon = { Icon(Icons.Filled.Restore, null) },
                        onClick = { menu = false; onRestore() }, modifier = Modifier.testTag("restore"))
                    onDelete?.let {
                        DropdownMenuItem(text = { Text("Delete forever") }, leadingIcon = { Icon(Icons.Filled.DeleteForever, null) },
                            onClick = { menu = false; it() }, modifier = Modifier.testTag("deleteForever"))
                    }
                }
            }
        },
        modifier = Modifier.combinedClickable(onClick = { menu = true }, onLongClick = { menu = true }).testTag("trashed-${node.name}"),
    )
}

/** "Deleted 2 days ago · removed in 28 days" (as on the iPhone). */
private fun trashedDetails(node: FileNode): String {
    val at = node.trashedAt ?: return if (node.isFolder) "Folder" else node.size?.let(::formatSize) ?: ""
    val deleted = "Deleted ${DateUtils.getRelativeTimeSpanString(at.toEpochMilli(), System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS)}"
    val left = maxOf(0L, 30 - Duration.between(at, Instant.now()).toDays())
    return if (left == 0L) "$deleted · removed soon" else "$deleted · removed in $left day${if (left == 1L) "" else "s"}"
}
