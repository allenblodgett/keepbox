package com.allenjblodgett.keepbox.photos

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.rememberCoroutineScope
import com.allenjblodgett.keepbox.core.formatSize
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.work.WorkInfo
import androidx.work.WorkManager
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map

/**
 * What backup is doing, from the running job (null when idle): how many are
 * done, and the ones sending now (up to three), each with the fraction sent.
 */
data class BackupProgress(val done: Int, val total: Int, val name: String?, val running: Boolean, val sending: List<Pair<String, Float>> = emptyList())

@Composable
fun backupProgress(): BackupProgress? {
    val context = LocalContext.current
    val work = remember { WorkManager.getInstance(context) }
    val flow = remember {
        combine(
            listOf("backup-now", "backup-periodic", "backup-on-new-media").map { name ->
                work.getWorkInfosForUniqueWorkFlow(name).map { infos -> infos.firstOrNull { it.state == WorkInfo.State.RUNNING } }
            },
        ) { running ->
            running.firstNotNullOfOrNull { it }?.progress?.let { p ->
                val total = p.getInt("total", 0)
                val names = p.getNullableStringArray("names")?.map { it.orEmpty() } ?: emptyList()
                val fractions = p.getDoubleArray("fractions") ?: DoubleArray(0)
                val sending = names.mapIndexed { i, name -> name to (fractions.getOrNull(i) ?: 0.0).toFloat() }
                if (total == 0) null else BackupProgress(p.getInt("done", 0), total, p.getString("name"), true, sending)
            }
        }
    }
    val state by flow.collectAsState(null)
    return state
}

private fun mediaPermissions(): Array<String> = when {
    Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.ACCESS_MEDIA_LOCATION)
    else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BackupScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    var settings by remember { mutableStateOf(Backup.settings(context)) }
    var allowed by remember {
        mutableStateOf(mediaPermissions().take(1).all { ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED })
    }
    val progress = backupProgress()

    fun update(next: Backup.Settings) {
        settings = next
        Backup.save(context, next)
    }

    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { results ->
        allowed = results[mediaPermissions().first()] == true
        if (allowed) update(settings.copy(enabled = true))
    }
    val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }

    Scaffold(topBar = {
        TopAppBar(title = { Text("Backup & storage") }, navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } })
    }) { padding ->
        Column(Modifier.padding(padding).verticalScroll(rememberScrollState())) {
            ListItem(
                headlineContent = { Text("Back up this phone") },
                supportingContent = { Text("Photos and videos go to your Keepbox library as their originals. Ones already there are skipped.") },
                trailingContent = {
                    Switch(settings.enabled, onCheckedChange = { on ->
                        if (on && !allowed) {
                            ask.launch(mediaPermissions())
                        } else {
                            update(settings.copy(enabled = on))
                        }
                        if (on && Build.VERSION.SDK_INT >= 33) notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }, modifier = Modifier.testTag("backupSwitch"))
                },
            )
            ListItem(
                headlineContent = { Text("Include videos") },
                trailingContent = { Switch(settings.includeVideos, onCheckedChange = { update(settings.copy(includeVideos = it)) }, enabled = settings.enabled) },
            )
            ListItem(
                headlineContent = { Text("Only on Wi-Fi") },
                supportingContent = { Text("Wait for Wi-Fi rather than use mobile data.") },
                trailingContent = { Switch(settings.wifiOnly, onCheckedChange = { update(settings.copy(wifiOnly = it)) }, enabled = settings.enabled) },
            )
            if (settings.enabled) {
                Column(Modifier.padding(16.dp)) {
                    if (progress != null) {
                        Text("Backing up · ${progress.done} of ${progress.total} done", style = MaterialTheme.typography.titleSmall, modifier = Modifier.testTag("backupStatus"))
                        LinearProgressIndicator(progress = { progress.done.toFloat() / progress.total }, Modifier.fillMaxWidth().padding(top = 8.dp))
                        // Each photo sending now (three at a time), with its own progress.
                        progress.sending.forEachIndexed { i, (name, fraction) ->
                            Text(name, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.padding(top = 12.dp).testTag("backupItem$i"))
                            LinearProgressIndicator(progress = { fraction }, Modifier.fillMaxWidth().padding(top = 4.dp))
                        }
                    } else {
                        Text("New photos back up on their own, even with the app closed.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Button(onClick = { Backup.runNow(context) }, modifier = Modifier.padding(top = 12.dp).testTag("backupNow")) { Text("Back Up Now") }
                    }
                }
            }
            HorizontalDivider(Modifier.padding(top = 8.dp))
            StorageSection()
        }
    }
}

/**
 * What the app keeps on this phone (all of it is cache: it loads again from
 * the server as needed), with a Clear for each.
 */
@Composable
private fun StorageSection() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var usage by remember { mutableStateOf<PhotoStorage.Usage?>(null) }
    var generation by remember { mutableIntStateOf(0) }
    LaunchedEffect(generation) { usage = withContext(Dispatchers.IO) { PhotoStorage.usage(context) } }

    fun clear(work: () -> Unit) {
        scope.launch {
            withContext(Dispatchers.IO) { work() }
            generation++
        }
    }

    Column(Modifier.padding(16.dp)) {
        Text("Storage", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary)
        Text(
            usage?.let { "${formatSize(it.total)} used on this phone" } ?: "…",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.testTag("storageTotal"),
        )
    }
    StorageRow("Originals", usage?.originals, "Full-size photos and videos you sent to other apps. Up to 1 GB.", "clearOriginals") {
        clear { PhotoStorage.clearOriginals(context) }
    }
    StorageRow("Previews", usage?.previews, "Large images you looked at. Up to 512 MB.", "clearPreviews") {
        clear { PhotoStorage.clearPreviews(context) }
    }
    StorageRow("Thumbnails", usage?.thumbnails, "Small images in the grids. Up to 1 GB.", "clearThumbnails") {
        clear { PhotoStorage.clearThumbnails(context) }
    }
}

@Composable
private fun StorageRow(title: String, bytes: Long?, hint: String, tag: String, onClear: () -> Unit) {
    ListItem(
        headlineContent = { Text(title) },
        supportingContent = {
            Column {
                Text(bytes?.let(::formatSize) ?: "…")
                Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        trailingContent = { TextButton(onClick = onClear, modifier = Modifier.testTag(tag)) { Text("Clear") } },
    )
}
