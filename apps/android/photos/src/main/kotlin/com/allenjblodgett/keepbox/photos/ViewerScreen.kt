package com.allenjblodgett.keepbox.photos

import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.DeleteForever
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.Wallpaper
import androidx.compose.material.icons.outlined.Info
import com.allenjblodgett.keepbox.core.updateAlbum
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import coil3.compose.AsyncImage
import com.allenjblodgett.keepbox.core.MediaAsset
import com.allenjblodgett.keepbox.core.RenditionKind
import com.allenjblodgett.keepbox.core.originalUrl
import com.allenjblodgett.keepbox.core.playbackLink
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import java.io.File
import kotlin.math.abs
import kotlin.math.max

/**
 * One photo or video at a time, swiping between them (as on the iPhone). Pinch
 * or double-tap to zoom, drag down to close (the photo follows the finger,
 * shrinking, and the black fades), tap to show or hide the bars.
 */
@Composable
fun ViewerScreen(
    library: Library,
    start: Int,
    onClose: () -> Unit,
    onAddToAlbum: (Set<java.util.UUID>) -> Unit = {},
    onOpenAlbum: (java.util.UUID) -> Unit = {},
    onOpenPerson: (java.util.UUID, String) -> Unit = { _, _ -> },
) {
    var info by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val assets = library.assets
    if (assets.isEmpty()) return onClose()
    val pager = rememberPagerState(initialPage = start.coerceIn(0, assets.lastIndex)) { assets.size }
    var chrome by remember { mutableStateOf(true) }
    var zoomed by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    // How far the photo has been pulled down to close.
    val pull = remember { Animatable(0f) }
    val closeDistance = with(LocalDensity.current) { 140.dp.toPx() }
    val progress = (pull.value / (closeDistance * 2)).coerceIn(0f, 1f)
    val current = assets.getOrNull(pager.currentPage)

    // Near the end: the next page of the library.
    LaunchedEffect(pager.currentPage) { if (pager.currentPage > assets.size - 20) library.loadMore() }

    Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 1f - progress * 0.6f))) {
        HorizontalPager(
            pager,
            userScrollEnabled = !zoomed,
            key = { assets[it].id },
            modifier = Modifier.fillMaxSize().testTag("viewer").graphicsLayer {
                translationY = pull.value
                val s = 1f - progress * 0.15f
                scaleX = s
                scaleY = s
            },
        ) { page ->
            val asset = assets[page]
            val isCurrent = page == pager.currentPage
            Pull(
                enabled = !zoomed,
                onPull = { scope.launch { pull.snapTo(max(0f, it)) } },
                onRelease = { distance, velocity ->
                    scope.launch {
                        if (distance > closeDistance || velocity > 1500f) onClose() else pull.animateTo(0f)
                    }
                },
            ) {
                if (asset.isVideo) {
                    VideoPage(library, asset, isCurrent) { chrome = !chrome }
                } else {
                    ZoomableImage(library, asset, onZoomChange = { if (isCurrent) zoomed = it }, onTap = { chrome = !chrome })
                }
            }
        }

        AnimatedVisibility(chrome && pull.value == 0f, enter = fadeIn(), exit = fadeOut(), modifier = Modifier.align(Alignment.TopStart)) {
            Row(
                Modifier.fillMaxWidth().background(Color.Black.copy(alpha = 0.35f)).statusBarsPadding().padding(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onClose, modifier = Modifier.testTag("close")) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Close", tint = Color.White) }
                current?.let {
                    Column {
                        Text(it.title ?: it.originalName ?: "", color = Color.White, style = MaterialTheme.typography.titleSmall, maxLines = 1)
                        Text(formatDate(it), color = Color.White.copy(alpha = 0.8f), style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
        AnimatedVisibility(chrome && pull.value == 0f, enter = fadeIn(), exit = fadeOut(), modifier = Modifier.align(Alignment.BottomCenter)) {
            Row(
                Modifier.fillMaxWidth().background(Color.Black.copy(alpha = 0.35f)).navigationBarsPadding().padding(8.dp),
                horizontalArrangement = androidx.compose.foundation.layout.Arrangement.SpaceEvenly,
            ) {
                IconButton(onClick = { current?.let { scope.launch { share(context, library, it) } } }) {
                    Icon(Icons.Filled.Share, "Send a Copy", tint = Color.White)
                }
                if (!library.isTrash) IconButton(onClick = {
                    current?.let { scope.launch { runCatching { library.toggleFavorite(it) }.onFailure { e -> Toast.makeText(context, e.message, Toast.LENGTH_LONG).show() } } }
                }, modifier = Modifier.testTag("favorite")) {
                    Icon(if (current?.favorite == true) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder,
                        if (current?.favorite == true) "Unfavorite" else "Favorite", tint = Color.White)
                }
                IconButton(onClick = { info = true }, modifier = Modifier.testTag("infoButton")) { Icon(Icons.Outlined.Info, "Info", tint = Color.White) }
                if (!library.isTrash) IconButton(onClick = { current?.let { onAddToAlbum(setOf(it.id)) } }, modifier = Modifier.testTag("viewerAddToAlbum")) {
                    Icon(Icons.Filled.AddPhotoAlternate, "Add to Album", tint = Color.White)
                }
                library.albumId?.let { album ->
                    IconButton(onClick = {
                        current?.let { a ->
                            scope.launch {
                                runCatching { library.client.updateAlbum(album, coverAssetId = a.id) }
                                    .onSuccess { Toast.makeText(context, "Album cover set", Toast.LENGTH_SHORT).show() }
                                    .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
                            }
                        }
                    }) { Icon(Icons.Filled.Wallpaper, "Make Album Cover", tint = Color.White) }
                }
                if (library.isTrash) {
                    IconButton(onClick = {
                        current?.let { a ->
                            scope.launch {
                                runCatching { library.restore(setOf(a.id)) }
                                    .onSuccess { Toast.makeText(context, "Restored", Toast.LENGTH_SHORT).show() }
                                    .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
                                if (library.assets.isEmpty()) onClose()
                            }
                        }
                    }, modifier = Modifier.testTag("viewerRestore")) { Icon(Icons.Filled.Restore, "Restore", tint = Color.White) }
                    IconButton(onClick = { confirmDelete = true }, modifier = Modifier.testTag("viewerDeleteForever")) {
                        Icon(Icons.Filled.DeleteForever, "Delete forever", tint = Color.White)
                    }
                } else {
                    IconButton(onClick = { confirmDelete = true }) { Icon(Icons.Filled.Delete, "Delete", tint = Color.White) }
                }
            }
        }
    }

    if (info && current != null) {
        InfoSheet(library, current, onDismiss = { info = false }, onOpenAlbum = { info = false; onOpenAlbum(it.id) },
            onOpenPerson = { id, name -> info = false; onOpenPerson(id, name) })
    }

    if (confirmDelete && current != null && library.isTrash) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete this ${if (current.isVideo) "video" else "photo"} for good?") },
            text = { Text("This can’t be undone.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDelete = false
                    scope.launch {
                        runCatching { library.deleteForever(setOf(current.id)) }.onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
                        if (library.assets.isEmpty()) onClose()
                    }
                }, modifier = Modifier.testTag("confirmDeleteForever")) { Text("Delete forever") }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
        )
    } else if (confirmDelete && current != null) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete this ${if (current.isVideo) "video" else "photo"}?") },
            text = { Text("It goes to Trash (in Albums), where you can restore it for 30 days.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDelete = false
                    scope.launch {
                        runCatching { library.trash(current) }.onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
                        if (library.assets.isEmpty()) onClose()
                    }
                }) { Text("Delete") }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
        )
    }
}

/**
 * Drag down to close: only a downward, mostly vertical drag at normal size;
 * sideways swipes go to the pager, and zoomed in, drags pan.
 */
@Composable
private fun Pull(enabled: Boolean, onPull: (Float) -> Unit, onRelease: (distance: Float, velocity: Float) -> Unit, content: @Composable () -> Unit) {
    Box(
        Modifier.fillMaxSize().pointerInput(enabled) {
            if (!enabled) return@pointerInput
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val tracker = VelocityTracker()
                var pulling = false
                var decided = false
                var distance = 0f
                while (true) {
                    val event = awaitPointerEvent()
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (event.changes.count { it.pressed } > 1) break // two fingers: a zoom
                    if (!change.pressed) break
                    val total = change.position - down.position
                    if (!decided && total.getDistance() > viewConfiguration.touchSlop) {
                        decided = true
                        pulling = change.isConsumed.not() && total.y > 0 && total.y > abs(total.x)
                    }
                    if (pulling) {
                        tracker.addPosition(change.uptimeMillis, change.position)
                        distance = total.y
                        onPull(distance)
                        change.consume()
                    }
                }
                if (pulling) onRelease(distance, tracker.calculateVelocity().y)
            }
        },
    ) { content() }
}

@Composable
private fun ZoomableImage(library: Library, asset: MediaAsset, onZoomChange: (Boolean) -> Unit, onTap: () -> Unit) {
    val context = LocalContext.current
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    fun setScale(s: Float) {
        scale = s.coerceIn(1f, 6f)
        if (scale <= 1.01f) offset = Offset.Zero
        onZoomChange(scale > 1.01f)
    }
    Box(
        Modifier.fillMaxSize()
            .pointerInput(Unit) {
                detectTapGestures(
                    onTap = { onTap() },
                    onDoubleTap = { point ->
                        if (scale > 1.01f) setScale(1f) else {
                            setScale(2.5f)
                            offset = (Offset(size.width / 2f, size.height / 2f) - point) * 1.5f
                        }
                    },
                )
            }
            .pointerInput(Unit) {
                // Two fingers zoom; one finger pans once zoomed (otherwise the pager or the pull get it).
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        val fingers = event.changes.count { it.pressed }
                        if (fingers > 1 || scale > 1.01f) {
                            if (fingers > 1) setScale(scale * event.calculateZoom())
                            if (scale > 1.01f) {
                                val limit = Offset(size.width * (scale - 1) / 2, size.height * (scale - 1) / 2)
                                val next = offset + event.calculatePan()
                                offset = Offset(next.x.coerceIn(-limit.x, limit.x), next.y.coerceIn(-limit.y, limit.y))
                            }
                            event.changes.forEach { it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                }
            },
    ) {
        val layer = Modifier.fillMaxSize().graphicsLayer {
            scaleX = scale
            scaleY = scale
            translationX = offset.x
            translationY = offset.y
        }
        // The thumbnail at once, then the 2048 px preview over it.
        AsyncImage(library.image(context, asset, RenditionKind.Thumb), null, layer, contentScale = ContentScale.Fit)
        AsyncImage(library.image(context, asset, RenditionKind.Preview), asset.title ?: asset.originalName, PhotoStorage.previewLoader(context),
            layer.testTag("viewerImage"), contentScale = ContentScale.Fit)
    }
}

/** A video streams from a signed link (no download first), and plays while on screen. */
@Composable
private fun VideoPage(library: Library, asset: MediaAsset, isCurrent: Boolean, onTap: () -> Unit) {
    val context = LocalContext.current
    var link by remember { mutableStateOf<String?>(null) }
    val player = remember { ExoPlayer.Builder(context).build() }
    DisposableEffect(Unit) { onDispose { player.release() } }
    LaunchedEffect(isCurrent) {
        if (!isCurrent) {
            player.pause()
            return@LaunchedEffect
        }
        if (link == null) {
            link = runCatching { library.client.playbackLink(asset) }.getOrNull()
            link?.let {
                player.setMediaItem(MediaItem.fromUri(it))
                player.prepare()
            }
        }
        player.play()
    }
    Box(Modifier.fillMaxSize().pointerInput(Unit) { detectTapGestures(onTap = { onTap() }) }) {
        if (link == null) {
            AsyncImage(library.image(context, asset, RenditionKind.Poster), null, PhotoStorage.previewLoader(context), Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
        } else {
            AndroidView(
                factory = { PlayerView(it).apply { this.player = player; setShowNextButton(false); setShowPreviousButton(false) } },
                modifier = Modifier.fillMaxSize().testTag("videoPlayer"),
            )
        }
    }
}

/** The original (full resolution, with its details), handed to another app. */
private suspend fun share(context: Context, library: Library, asset: MediaAsset) {
    Toast.makeText(context, "Preparing…", Toast.LENGTH_SHORT).show()
    try {
        val file = withContext(Dispatchers.IO) {
            val fallback = "${asset.id}.${if (asset.isVideo) "mp4" else "jpg"}"
            val dir = File(PhotoStorage.originalDir(context), asset.id.toString()).apply { mkdirs() }
            // The server's name made safe: ".." or "a/b" can't point outside this folder.
            val out = com.allenjblodgett.keepbox.core.safeChild(dir, asset.originalName, fallback)
            if (out.exists()) {
                out.setLastModified(System.currentTimeMillis()) // sent again: pruned last
            } else {
                val request = Request.Builder().url(library.client.originalUrl(asset))
                    .apply { library.client.authorization?.let { header("Authorization", it) } }.build()
                com.allenjblodgett.keepbox.core.KeepboxClient.defaultHttp.newCall(request).execute().use { response ->
                    check(response.isSuccessful) { "The original couldn’t be downloaded (${response.code})" }
                    // Into a part file first: a broken download isn't taken for the original next time.
                    val part = File(out.parentFile, ".${out.name}.part")
                    try {
                        part.outputStream().use { response.body.byteStream().copyTo(it) }
                        check(part.renameTo(out)) { "The original couldn’t be saved" }
                    } finally {
                        part.delete()
                    }
                }
                PhotoStorage.pruneOriginals(context, keep = out)
            }
            out
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
        val intent = Intent(Intent.ACTION_SEND).setType(asset.mimeType).putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        context.startActivity(Intent.createChooser(intent, "Send a copy"))
    } catch (e: Exception) {
        Toast.makeText(context, e.message, Toast.LENGTH_LONG).show()
    }
}
