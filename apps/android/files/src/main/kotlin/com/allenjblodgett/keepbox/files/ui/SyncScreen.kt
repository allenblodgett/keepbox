package com.allenjblodgett.keepbox.files.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.ui.Alignment
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import com.allenjblodgett.keepbox.core.Transfers
import java.time.Instant
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.allenjblodgett.keepbox.core.UploadQueue
import com.allenjblodgett.keepbox.core.formatSize

/** The top bar's way to the Sync screen: a badge counts transfers under way and failures, red when some failed. */
@Composable
fun SyncButton(uploads: UploadQueue, transfers: Transfers, onClick: () -> Unit) {
    val queued by uploads.items.collectAsState()
    val others by transfers.items.collectAsState()
    val active = queued.count { it.isActive } + others.count { it.state == Transfers.State.Running }
    val failed = queued.count { it.state == UploadQueue.State.Failed } + others.count { it.state == Transfers.State.Failed }
    IconButton(onClick = onClick, modifier = Modifier.testTag("sync")) {
        BadgedBox(badge = {
            when {
                failed > 0 -> Badge(containerColor = MaterialTheme.colorScheme.error) { Text("${active + failed}") }
                active > 0 -> Badge(containerColor = MaterialTheme.colorScheme.primary) { Text("$active") }
            }
        }) {
            Icon(Icons.Filled.Sync, "Sync")
        }
    }
}

/** One finished upload or download, for the Recent list. */
private class Recent(val key: String, val name: String, val up: Boolean, val detail: String, val at: Instant?, val upload: UploadQueue.Item?)

/**
 * What's going between this phone and the server: uploads (three at a time,
 * the rest waiting, plus other apps' saves), downloads (opening, keeping
 * offline, updating kept copies, other apps opening our files), failures,
 * and what finished recently.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SyncScreen(uploads: UploadQueue, transfers: Transfers, onOpenFolder: (UploadQueue.Item) -> Unit, onBack: () -> Unit) {
    val queued by uploads.items.collectAsState()
    val others by transfers.items.collectAsState()
    val running = others.filter { it.state == Transfers.State.Running }
    val sending = queued.filter { it.state == UploadQueue.State.Uploading } + queued.filter { it.state == UploadQueue.State.Waiting }
    val saving = running.filter { it.direction == Transfers.Direction.Up }
    val fetching = running.filter { it.direction == Transfers.Direction.Down }
    val failedUploads = queued.filter { it.state == UploadQueue.State.Failed }
    val failedOthers = others.filter { it.state == Transfers.State.Failed }
    val recent = (
        queued.filter { it.isFinished }.map { item ->
            val done = item.state == UploadQueue.State.Done
            Recent("u-${item.id}", item.name, true, if (done) "Uploaded to ${item.folderName}" else "Upload cancelled", item.finishedAt, item.takeIf { done })
        } + others.filter { it.state == Transfers.State.Done }.map { t ->
            Recent("t-${t.id}", t.name, t.direction == Transfers.Direction.Up, listOfNotNull(t.kind.label, t.size?.let(::formatSize)).joinToString(" · "), t.finishedAt, null)
        }
    ).sortedByDescending { it.at }

    Scaffold(topBar = {
        TopAppBar(title = { Text("Sync") }, navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } })
    }) { padding ->
        if (sending.isEmpty() && saving.isEmpty() && fetching.isEmpty() && failedUploads.isEmpty() && failedOthers.isEmpty() && recent.isEmpty()) {
            Column(Modifier.padding(padding).fillMaxSize().testTag("syncEmpty")) {
                Message("Everything’s up to date")
            }
            return@Scaffold
        }
        LazyColumn(Modifier.padding(padding).fillMaxSize()) {
            if (sending.isNotEmpty() || saving.isNotEmpty()) header("Uploading")
            items(sending, key = { "u-${it.id}" }) { item ->
                ListItem(
                    headlineContent = { Text(item.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
                    supportingContent = {
                        Column {
                            Text(
                                if (item.state == UploadQueue.State.Waiting) "Waiting · to ${item.folderName}"
                                else listOfNotNull(item.size.takeIf { it > 0 }?.let(::formatSize), "to ${item.folderName}").joinToString(" · "),
                                maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                            if (item.state == UploadQueue.State.Uploading) Bar(item.fraction.toFloat())
                        }
                    },
                    leadingContent = { Icon(Icons.Filled.ArrowUpward, null, tint = MaterialTheme.colorScheme.primary) },
                    trailingContent = {
                        IconButton(onClick = { uploads.cancel(item.id) }, modifier = Modifier.testTag("cancelUpload-${item.name}")) {
                            Icon(Icons.Filled.Close, "Cancel")
                        }
                    },
                    modifier = Modifier.testTag("upload-${item.name}"),
                )
            }
            items(saving, key = { "t-${it.id}" }) { TransferRow(it) }
            if (fetching.isNotEmpty()) header("Downloading")
            items(fetching, key = { "t-${it.id}" }) { TransferRow(it) }
            if (failedUploads.isNotEmpty() || failedOthers.isNotEmpty()) header("Failed")
            items(failedUploads, key = { "u-${it.id}" }) { item ->
                FailedRow(item.name, true, item.error ?: "The upload failed.", item.name) {
                    TextButton(onClick = { uploads.retry(item.id) }, modifier = Modifier.testTag("retryUpload-${item.name}")) { Text("Retry") }
                    TextButton(onClick = { uploads.dismiss(item.id) }, modifier = Modifier.testTag("dismissUpload-${item.name}")) { Text("Dismiss") }
                }
            }
            items(failedOthers, key = { "t-${it.id}" }) { t ->
                FailedRow(t.name, t.direction == Transfers.Direction.Up, "${t.kind.label}: ${t.error ?: "it didn’t finish."}", t.name) {
                    TextButton(onClick = { transfers.dismiss(t.id) }, modifier = Modifier.testTag("dismissTransfer-${t.name}")) { Text("Dismiss") }
                }
            }
            if (recent.isNotEmpty()) {
                header("Recent") {
                    TextButton(onClick = { uploads.clearFinished(); transfers.clearFinished() }, modifier = Modifier.testTag("clearDone")) { Text("Clear") }
                }
            }
            items(recent, key = { it.key }) { r ->
                ListItem(
                    headlineContent = { Text(r.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
                    supportingContent = { Text(r.detail, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    leadingContent = {
                        Icon(if (r.up) Icons.Filled.ArrowUpward else Icons.Filled.ArrowDownward, if (r.up) "Uploaded" else "Downloaded",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    },
                    // A finished upload opens the folder it went into.
                    modifier = (r.upload?.let { item -> Modifier.clickable { onOpenFolder(item) } } ?: Modifier).testTag("done-${r.name}"),
                )
            }
        }
    }
}

/** A download, or another app's save: why it's moving, and how far along (no cancel: it belongs to what started it). */
@Composable
private fun TransferRow(t: Transfers.Transfer) {
    val up = t.direction == Transfers.Direction.Up
    ListItem(
        headlineContent = { Text(t.name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
        supportingContent = {
            Column {
                Text(listOfNotNull(t.kind.label, t.size?.takeIf { it > 0 }?.let(::formatSize)).joinToString(" · "), maxLines = 1)
                Bar(t.fraction)
            }
        },
        leadingContent = { Icon(if (up) Icons.Filled.ArrowUpward else Icons.Filled.ArrowDownward, null, tint = MaterialTheme.colorScheme.primary) },
        modifier = Modifier.testTag("${if (up) "saving" else "download"}-${t.name}"),
    )
}

@Composable
private fun FailedRow(name: String, up: Boolean, error: String, tag: String, actions: @Composable () -> Unit) {
    ListItem(
        headlineContent = { Text(name, maxLines = 1, overflow = TextOverflow.MiddleEllipsis) },
        supportingContent = { Text(error, color = MaterialTheme.colorScheme.error) },
        leadingContent = { Icon(if (up) Icons.Filled.ArrowUpward else Icons.Filled.ArrowDownward, null, tint = MaterialTheme.colorScheme.error) },
        trailingContent = { Row { actions() } },
        modifier = Modifier.testTag("failed-$tag"),
    )
}

/** Progress; null: under way, amount unknown. */
@Composable
private fun Bar(fraction: Float?) {
    if (fraction != null) {
        LinearProgressIndicator(progress = { fraction }, Modifier.fillMaxWidth().padding(top = 6.dp))
    } else {
        LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 6.dp))
    }
}

/** A section's title, with an optional action at its end. */
private fun LazyListScope.header(title: String, action: (@Composable () -> Unit)? = null) {
    item(key = "header-$title") {
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 16.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
            action?.invoke()
        }
    }
}
