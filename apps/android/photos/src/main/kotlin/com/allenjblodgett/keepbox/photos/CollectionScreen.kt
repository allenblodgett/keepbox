package com.allenjblodgett.keepbox.photos

import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.DeleteForever
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayCircle
import androidx.compose.material.icons.filled.RemoveCircleOutline
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.allenjblodgett.keepbox.core.MediaAsset
import com.allenjblodgett.keepbox.core.RenditionKind
import kotlinx.coroutines.launch
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import java.util.UUID

/**
 * A grid of photos by month: the library itself, or an album, a person or a
 * place. Tap to open; touch and hold to select several (then favorite, add to
 * an album, remove from the album or delete; in the trash, restore or delete
 * for good). Pinch for more or fewer per row.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CollectionScreen(
    library: Library,
    title: String,
    onOpen: (Int) -> Unit,
    onAddToAlbum: (Set<UUID>, onDone: () -> Unit) -> Unit,
    onBack: (() -> Unit)? = null,
    subtitle: String? = null,
    onSubtitle: () -> Unit = {},
    actions: @Composable () -> Unit = {},
    extraMenu: @Composable (close: () -> Unit) -> Unit = {},
    emptyText: String = "Nothing here.",
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val grid = rememberLazyGridState()
    var columns by rememberSaveable { mutableIntStateOf(4) }
    var menu by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf(emptySet<UUID>()) }
    var confirmDelete by remember { mutableStateOf(false) }
    val selecting = selected.isNotEmpty()
    val assets = library.assets

    fun act(block: suspend () -> Unit) = scope.launch {
        runCatching { block() }.onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
        selected = emptySet()
    }

    BackHandler(selecting) { selected = emptySet() }
    LaunchedEffect(library) { if (library.assets.isEmpty()) library.reload() }
    val nearEnd by remember { derivedStateOf { grid.layoutInfo.visibleItemsInfo.lastOrNull()?.index?.let { it > grid.layoutInfo.totalItemsCount - 60 } == true } }
    LaunchedEffect(nearEnd) { if (nearEnd) library.loadMore() }

    Scaffold(topBar = {
        if (selecting) {
            val allFavorite = assets.filter { it.id in selected }.all { it.favorite }
            TopAppBar(
                title = { Text("${selected.size} selected") },
                navigationIcon = { IconButton(onClick = { selected = emptySet() }) { Icon(Icons.Filled.Close, "Cancel") } },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.secondaryContainer),
                actions = if (library.isTrash) { {
                    IconButton(onClick = { act { library.restore(selected) } }, modifier = Modifier.testTag("selRestore")) {
                        Icon(Icons.Filled.Restore, "Restore")
                    }
                    IconButton(onClick = { confirmDelete = true }, modifier = Modifier.testTag("selDeleteForever")) {
                        Icon(Icons.Filled.DeleteForever, "Delete forever")
                    }
                } } else { {
                    IconButton(onClick = { act { library.setFavorite(selected, !allFavorite) } }, modifier = Modifier.testTag("selFavorite")) {
                        Icon(if (allFavorite) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder, if (allFavorite) "Unfavorite" else "Favorite")
                    }
                    IconButton(onClick = { onAddToAlbum(selected) { selected = emptySet() } }, modifier = Modifier.testTag("selAddToAlbum")) {
                        Icon(Icons.Filled.AddPhotoAlternate, "Add to Album")
                    }
                    if (library.albumId != null) {
                        IconButton(onClick = { act { library.removeFromAlbum(selected) } }, modifier = Modifier.testTag("selRemove")) {
                            Icon(Icons.Filled.RemoveCircleOutline, "Remove from Album")
                        }
                    }
                    IconButton(onClick = { confirmDelete = true }, modifier = Modifier.testTag("selDelete")) { Icon(Icons.Filled.Delete, "Delete") }
                } },
            )
        } else {
            TopAppBar(
                title = {
                    Column {
                        Text(title, maxLines = 1)
                        subtitle?.let {
                            Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.clickable(onClick = onSubtitle))
                        }
                    }
                },
                navigationIcon = { onBack?.let { IconButton(onClick = it) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") } } },
                actions = {
                    actions()
                    Box {
                        IconButton(onClick = { menu = true }, modifier = Modifier.testTag("libraryMenu")) { Icon(Icons.Filled.MoreVert, "Show") }
                        DropdownMenu(menu, onDismissRequest = { menu = false }) {
                            Filter.entries.forEach { f ->
                                DropdownMenuItem(
                                    text = { Text(f.label) },
                                    leadingIcon = { if (library.filter == f) Icon(Icons.Filled.Check, null) },
                                    onClick = { menu = false; scope.launch { library.show(f) } },
                                )
                            }
                            HorizontalDivider()
                            listOf(false to "Newest First", true to "Oldest First").forEach { (oldest, label) ->
                                DropdownMenuItem(
                                    text = { Text(label) },
                                    leadingIcon = { if (library.oldestFirst == oldest) Icon(Icons.Filled.Check, null) },
                                    onClick = { menu = false; scope.launch { library.show(library.filter, oldest) } },
                                )
                            }
                            extraMenu { menu = false }
                        }
                    }
                },
            )
        }
    }) { padding ->
        PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; library.reload(); refreshing = false } }, Modifier.padding(padding)) {
            if (assets.isEmpty() && !library.loading) {
                Text(
                    library.error ?: if (library.filter == Filter.All) emptyText else "Nothing here.",
                    Modifier.fillMaxWidth().padding(32.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            LazyVerticalGrid(
                columns = GridCells.Fixed(columns),
                state = grid,
                contentPadding = PaddingValues(bottom = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
                modifier = Modifier.fillMaxSize().testTag("timeline").pointerInput(Unit) {
                    var acc = 1f
                    detectTransformGestures { _, _, zoom, _ ->
                        acc *= zoom
                        if (acc > 1.3f && columns > 2) { columns--; acc = 1f }
                        if (acc < 0.77f && columns < 8) { columns++; acc = 1f }
                    }
                },
            ) {
                var lastMonth: java.time.YearMonth? = null
                assets.forEachIndexed { index, asset ->
                    val month = asset.month()
                    if (month != lastMonth) {
                        lastMonth = month
                        item(key = "month-$month-$index", span = { GridItemSpan(maxLineSpan) }) {
                            Text(
                                month.format(DateTimeFormatter.ofPattern("MMMM yyyy", Locale.getDefault())),
                                Modifier.padding(start = 12.dp, top = 16.dp, bottom = 8.dp),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                    item(key = asset.id) {
                        val isSelected = asset.id in selected
                        Tile(
                            library, asset, selecting, isSelected,
                            onClick = {
                                if (selecting) selected = if (isSelected) selected - asset.id else selected + asset.id else onOpen(index)
                            },
                            onLongClick = { selected = selected + asset.id },
                        )
                    }
                }
            }
        }
    }

    if (confirmDelete && library.isTrash) {
        val n = selected.size
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text(if (n == 1) "Delete 1 item for good?" else "Delete $n items for good?") },
            text = { Text("This can’t be undone.") },
            confirmButton = {
                TextButton(onClick = { confirmDelete = false; act { library.deleteForever(selected) } }, modifier = Modifier.testTag("confirmDeleteForever")) {
                    Text("Delete forever")
                }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
        )
    } else if (confirmDelete) {
        val n = selected.size
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text(if (n == 1) "Delete 1 item?" else "Delete $n items?") },
            text = { Text("They go to Trash (in Albums), where you can restore them for 30 days.") },
            confirmButton = { TextButton(onClick = { confirmDelete = false; act { library.trash(selected) } }) { Text("Delete") } },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun Tile(library: Library, asset: MediaAsset, selecting: Boolean, selected: Boolean, onClick: () -> Unit, onLongClick: () -> Unit) {
    val context = LocalContext.current
    Box(
        Modifier.aspectRatio(1f).background(MaterialTheme.colorScheme.surfaceVariant)
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .testTag("tile"),
    ) {
        if (asset.renditions.thumb != null) {
            AsyncImage(library.image(context, asset, RenditionKind.Thumb), contentDescription = asset.title ?: asset.originalName,
                contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize().padding(if (selected) 8.dp else 0.dp))
        }
        Row(Modifier.align(Alignment.BottomStart).padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            if (asset.isVideo) {
                Icon(Icons.Filled.PlayCircle, null, Modifier.size(16.dp), tint = Color.White)
                asset.durationMs?.let { Text(clock(it / 1000), color = Color.White, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(start = 2.dp)) }
            }
        }
        if (asset.favorite) Icon(Icons.Filled.Favorite, null, Modifier.align(Alignment.BottomEnd).padding(4.dp).size(14.dp), tint = Color.White)
        if (selecting) {
            Box(Modifier.align(Alignment.TopStart).padding(4.dp)) {
                if (selected) {
                    Icon(Icons.Filled.CheckCircle, "Selected", Modifier.size(22.dp).background(Color.White, CircleShape), tint = MaterialTheme.colorScheme.primary)
                } else {
                    Box(Modifier.size(22.dp).border(2.dp, Color.White, CircleShape))
                }
            }
        }
    }
}

fun clock(seconds: Int): String = if (seconds >= 3600) "%d:%02d:%02d".format(seconds / 3600, seconds / 60 % 60, seconds % 60)
else "%d:%02d".format(seconds / 60, seconds % 60)

fun formatDate(asset: MediaAsset): String =
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
        .format((asset.takenAt ?: asset.sortAt).atZone(java.time.ZoneId.systemDefault()))
