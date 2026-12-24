package com.allenjblodgett.keepbox.photos

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PhotoAlbum
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.allenjblodgett.keepbox.core.Album
import com.allenjblodgett.keepbox.core.FaceSettings
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.Person
import com.allenjblodgett.keepbox.core.Place
import com.allenjblodgett.keepbox.core.addToAlbum
import com.allenjblodgett.keepbox.core.albums
import com.allenjblodgett.keepbox.core.createAlbum
import com.allenjblodgett.keepbox.core.faceCropUrl
import com.allenjblodgett.keepbox.core.faceSettings
import com.allenjblodgett.keepbox.core.people
import com.allenjblodgett.keepbox.core.places
import com.allenjblodgett.keepbox.core.renamePerson
import com.allenjblodgett.keepbox.core.setFaceRecognition
import com.allenjblodgett.keepbox.core.thumbUrl
import kotlinx.coroutines.launch
import java.util.UUID

/** Loads a list, with pull to refresh and the error if it fails. */
private class Loader<T>(private val load: suspend () -> T) {
    var value by mutableStateOf<T?>(null)
    var error by mutableStateOf<String?>(null)
    suspend fun refresh() {
        runCatching { load() }.onSuccess { value = it; error = null }.onFailure { error = it.message }
    }
}

// ---- Albums ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AlbumsScreen(client: KeepboxClient, librarySpace: UUID?, onOpenTrash: () -> Unit, onOpen: (Album) -> Unit) {
    val scope = rememberCoroutineScope()
    val loader = remember(client) { Loader { client.albums() } }
    var refreshing by remember { mutableStateOf(false) }
    var naming by remember { mutableStateOf(false) }
    LaunchedEffect(loader) { loader.refresh() }

    Scaffold(
        topBar = { TopAppBar(title = { Text("Albums") }) },
        floatingActionButton = {
            if (librarySpace != null) FloatingActionButton(onClick = { naming = true }, modifier = Modifier.testTag("newAlbum")) { Icon(Icons.Filled.Add, "New Album") }
        },
    ) { padding ->
        PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; loader.refresh(); refreshing = false } }, Modifier.padding(padding)) {
            val albums = loader.value
            LazyVerticalGrid(
                GridCells.Adaptive(160.dp),
                Modifier.fillMaxSize().testTag("albums"),
                contentPadding = PaddingValues(12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // The library's other places (as on the iPhone): the trash.
                item(key = "trash", span = { GridItemSpan(maxLineSpan) }) {
                    ListItem(
                        headlineContent = { Text("Trash") },
                        leadingContent = { Icon(Icons.Filled.Delete, null, tint = MaterialTheme.colorScheme.primary) },
                        modifier = Modifier.clip(RoundedCornerShape(10.dp)).clickable(onClick = onOpenTrash).testTag("trash"),
                    )
                }
                if (albums != null && albums.isEmpty()) {
                    item(key = "empty", span = { GridItemSpan(maxLineSpan) }) {
                        Text(loader.error ?: "No albums yet. Tap + to make one, or select photos and add them to an album.",
                            Modifier.padding(20.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                items(albums.orEmpty(), key = { it.id }) { album ->
                    Column(Modifier.clickable { onOpen(album) }.testTag("album")) {
                        Cover(client, album.coverAssetId, Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(10.dp)))
                        Text(album.title, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 6.dp))
                        Text(
                            buildString { append(if (album.count == 1) "1 item" else "${album.count} items"); if (album.sharedWithMe == true) append(" · Shared") },
                            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
    if (naming && librarySpace != null) {
        NameDialog("New Album", "", "Create", onDismiss = { naming = false }) { title ->
            naming = false
            scope.launch {
                runCatching { client.createAlbum(title, librarySpace) }.onSuccess { loader.refresh() }
            }
        }
    }
}

@Composable
private fun Cover(client: KeepboxClient, asset: UUID?, modifier: Modifier) {
    val context = LocalContext.current
    Box(modifier.background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
        if (asset != null) {
            AsyncImage(client.image(context, client.thumbUrl(asset)), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        } else {
            Icon(Icons.Filled.PhotoAlbum, null, Modifier.size(40.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** Add the selected photos to an album, or to a new one. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddToAlbumSheet(client: KeepboxClient, librarySpace: UUID?, ids: Set<UUID>, onDone: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val loader = remember(client) { Loader { client.albums().filter { it.sharedWithMe != true } } }
    var naming by remember { mutableStateOf(false) }
    LaunchedEffect(loader) { loader.refresh() }

    fun finish(block: suspend () -> String) = scope.launch {
        runCatching { block() }
            .onSuccess { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
            .onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
        onDone()
    }

    ModalBottomSheet(onDismissRequest = onDone) {
        Text(if (ids.size == 1) "Add 1 item to…" else "Add ${ids.size} items to…", style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp))
        LazyColumn(Modifier.semantics { testTagsAsResourceId = true }.testTag("albumPicker")) {
            if (librarySpace != null) item {
                ListItem(
                    headlineContent = { Text("New Album…") },
                    leadingContent = { Icon(Icons.Filled.Add, null, Modifier.size(48.dp).padding(12.dp)) },
                    modifier = Modifier.clickable { naming = true },
                )
            }
            items(loader.value.orEmpty(), key = { it.id }) { album ->
                ListItem(
                    headlineContent = { Text(album.title) },
                    supportingContent = { Text(if (album.count == 1) "1 item" else "${album.count} items") },
                    leadingContent = { Cover(client, album.coverAssetId, Modifier.size(48.dp).clip(RoundedCornerShape(6.dp))) },
                    modifier = Modifier.clickable { finish { client.addToAlbum(album.id, ids.toList()); "Added to ${album.title}" } },
                )
            }
        }
    }
    if (naming && librarySpace != null) {
        NameDialog("New Album", "", "Create", onDismiss = { naming = false }) { title ->
            naming = false
            finish { client.createAlbum(title, librarySpace, ids.toList()); "Added to $title" }
        }
    }
}

@Composable
fun NameDialog(title: String, initial: String, confirm: String, onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { OutlinedTextField(text, { text = it }, singleLine = true, modifier = Modifier.testTag("nameField")) },
        confirmButton = { TextButton(onClick = { onConfirm(text.trim()) }, enabled = text.isNotBlank()) { Text(confirm) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

// ---- People ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PeopleScreen(client: KeepboxClient, librarySpace: UUID?, onOpen: (Person) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val settings = remember(client) { Loader<FaceSettings?> { librarySpace?.let { client.faceSettings(it) } } }
    val people = remember(client) { Loader { librarySpace?.let { client.people(it) }.orEmpty() } }
    var refreshing by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf<Person?>(null) }
    suspend fun refresh() { settings.refresh(); people.refresh() }
    LaunchedEffect(client) { refresh() }

    Scaffold(topBar = { TopAppBar(title = { Text("People") }) }) { padding ->
        PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; refresh(); refreshing = false } }, Modifier.padding(padding)) {
            val s = settings.value
            when {
                librarySpace == null -> Text("No library.", Modifier.padding(32.dp))
                s != null && !s.enabled -> Column(Modifier.padding(32.dp)) {
                    Text(
                        when {
                            !s.allowed -> "Face recognition isn’t available on this server."
                            s.canChange -> "Turn on face recognition to find the people in your photos. It runs on your server; nothing leaves it."
                            else -> "Face recognition is off for this library."
                        },
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (s.allowed && s.canChange) {
                        Button(onClick = {
                            scope.launch { runCatching { client.setFaceRecognition(librarySpace, true) }; refresh() }
                        }, Modifier.padding(top = 16.dp)) { Text("Turn On") }
                    }
                }
                else -> Column {
                    if (s != null && s.scanned < s.total) {
                        Text("Looking for faces: ${s.scanned} of ${s.total} photos", style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
                    }
                    if (people.value?.isEmpty() == true) {
                        Text("No people found yet.", Modifier.padding(32.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    LazyVerticalGrid(
                        GridCells.Adaptive(100.dp),
                        Modifier.fillMaxSize().testTag("people"),
                        contentPadding = PaddingValues(12.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        items(people.value.orEmpty(), key = { it.id }) { person ->
                            Column(
                                Modifier.combinedClickable(onClick = { onOpen(person) }, onLongClick = { renaming = person }),
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(CircleShape).background(MaterialTheme.colorScheme.surfaceVariant),
                                    contentAlignment = Alignment.Center) {
                                    person.coverFaceId?.let {
                                        AsyncImage(client.image(context, client.faceCropUrl(it, 240)), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                                    } ?: Icon(Icons.Filled.Person, null)
                                }
                                Text(person.name ?: "Add Name", style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                    color = if (person.name == null) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                    modifier = Modifier.padding(top = 4.dp).clickable { if (person.name == null) renaming = person else onOpen(person) })
                                Text("${person.photoCount}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
        }
    }
    renaming?.let { person ->
        NameDialog(if (person.name == null) "Add Name" else "Rename", person.name.orEmpty(), "Save", onDismiss = { renaming = null }) { name ->
            renaming = null
            scope.launch {
                runCatching { client.renamePerson(person.id, name) }.onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
                people.refresh()
            }
        }
    }
}

// ---- Places ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PlacesScreen(client: KeepboxClient, onOpen: (Place) -> Unit) {
    val scope = rememberCoroutineScope()
    val loader = remember(client) { Loader { client.places() } }
    var refreshing by remember { mutableStateOf(false) }
    LaunchedEffect(loader) { loader.refresh() }

    Scaffold(topBar = { TopAppBar(title = { Text("Places") }) }) { padding ->
        PullToRefreshBox(refreshing, onRefresh = { scope.launch { refreshing = true; loader.refresh(); refreshing = false } }, Modifier.padding(padding)) {
            if (loader.value?.isEmpty() == true) {
                Text(loader.error ?: "No places yet. Photos with a location show up here.", Modifier.padding(32.dp),
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            LazyColumn(Modifier.fillMaxSize().testTag("places")) {
                items(loader.value.orEmpty(), key = { it.label }) { place ->
                    ListItem(
                        headlineContent = { Text(place.label.ifEmpty { "Unknown place" }) },
                        supportingContent = { Text(if (place.count == 1) "1 item" else "${place.count} items") },
                        leadingContent = { Cover(client, place.coverAssetId, Modifier.size(56.dp).clip(RoundedCornerShape(8.dp))) },
                        modifier = Modifier.clickable { onOpen(place) },
                    )
                }
            }
        }
    }
}
