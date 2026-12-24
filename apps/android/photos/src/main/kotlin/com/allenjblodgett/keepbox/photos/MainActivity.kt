package com.allenjblodgett.keepbox.photos

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.PhotoAlbum
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.Place
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateMapOf
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.currentBackStackEntryAsState
import com.allenjblodgett.keepbox.core.TimelineQuery
import com.allenjblodgett.keepbox.core.deleteAlbum
import com.allenjblodgett.keepbox.core.updateAlbum
import java.util.UUID
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Logout
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.allenjblodgett.keepbox.core.Account
import com.allenjblodgett.keepbox.core.AccountStore
import com.allenjblodgett.keepbox.ui.KeepboxTheme
import com.allenjblodgett.keepbox.ui.SignInScreen
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable

@Serializable object Timeline
@Serializable object Albums
@Serializable object People
@Serializable object Places
/** One album, person or place ("album:<id>", "person:<id>", "place:<label>"), or the trash ("trash"). */
@Serializable data class Collection(val key: String, val title: String)
/** The viewer over a collection ("library" for the timeline). */
@Serializable data class Viewer(val key: String, val index: Int)
@Serializable object BackupSettings
@Serializable object AddAccount

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val accounts = (application as KeepboxPhotos).accounts
        // Debug builds only, for automated tests: sign in with a token without the browser.
        if (BuildConfig.DEBUG) {
            val server = intent.getStringExtra("keepbox.test.server")
            val token = intent.getStringExtra("keepbox.test.token")
            if (server != null && token != null) kotlinx.coroutines.runBlocking {
                runCatching { accounts.add(com.allenjblodgett.keepbox.core.ServerDiscovery.discover(server), token) }
            }
        }
        Backup.schedule(this) // keeps hourly and new-photo backups going after updates
        setContent {
            KeepboxTheme {
                Surface(Modifier.semantics { testTagsAsResourceId = true }) { PhotosApp(accounts) }
            }
        }
    }

    /** Signed in or out in Keepbox Files meanwhile? */
    override fun onResume() {
        super.onResume()
        (application as KeepboxPhotos).accounts.reload()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }
}

@Composable
fun PhotosApp(accounts: AccountStore) {
    val list by accounts.accounts.collectAsState()
    var generation by remember { mutableIntStateOf(0) }
    val account = remember(list, generation) { accounts.current }
    val client = remember(account) { account?.let { accounts.client(it) } }

    if (account == null || client == null) {
        SignInScreen(PhotosIdentity, accounts, onDone = { generation++ })
        return
    }

    val signedOut: () -> Unit = { accounts.forget(account); generation++ }
    val scope = rememberCoroutineScope()
    val progress = backupProgress()
    // The personal library: where new albums go and whose people are shown.
    var librarySpace by remember(client) { mutableStateOf<UUID?>(null) }
    LaunchedEffect(client) { librarySpace = runCatching { client.spaces().firstOrNull { it.isPersonal }?.id }.getOrNull() }
    // Each collection's loaded photos, shared by its grid and its viewer.
    val collections = remember(client) { mutableStateMapOf("library" to Library(client, signedOut)) }
    fun collection(key: String): Library = collections.getOrPut(key) {
        // Photos restored from the trash belong in the library again.
        if (key == "trash") return@getOrPut Library(client, signedOut, TimelineQuery(trashed = true),
            onRestored = { collections["library"]?.let { scope.launch { it.reload() } } })
        val (kind, value) = key.split(":", limit = 2)
        when (kind) {
            "album" -> Library(client, signedOut, albumId = UUID.fromString(value))
            "person" -> Library(client, signedOut, TimelineQuery(personId = UUID.fromString(value)))
            else -> Library(client, signedOut, TimelineQuery(place = value))
        }
    }
    var adding by remember { mutableStateOf<Pair<Set<UUID>, () -> Unit>?>(null) }
    val addToAlbum: (Set<UUID>, () -> Unit) -> Unit = { ids, done -> adding = ids to done }

    androidx.compose.runtime.key(account.id, generation) {
        val nav = rememberNavController()
        val entry by nav.currentBackStackEntryAsState()
        val tabs = listOf(
            Triple(Timeline, "Library", Icons.Filled.PhotoLibrary),
            Triple(Albums, "Albums", Icons.Filled.PhotoAlbum),
            Triple(People, "People", Icons.Filled.People),
            Triple(Places, "Places", Icons.Filled.Place),
        )
        val onTab = tabs.any { (route, _, _) -> entry?.destination?.hasRoute(route::class) == true }
        Scaffold(
            contentWindowInsets = WindowInsets(0),
            bottomBar = {
                if (onTab) NavigationBar {
                    tabs.forEach { (route, label, icon) ->
                        NavigationBarItem(
                            selected = entry?.destination?.hasRoute(route::class) == true,
                            onClick = {
                                nav.navigate(route) {
                                    popUpTo(nav.graph.findStartDestination().id) { saveState = true }
                                    launchSingleTop = true
                                    restoreState = true
                                }
                            },
                            icon = { Icon(icon, null) },
                            label = { Text(label) },
                            modifier = Modifier.testTag("tab$label"),
                        )
                    }
                }
            },
        ) { padding ->
            NavHost(nav, startDestination = Timeline, modifier = Modifier.padding(bottom = padding.calculateBottomPadding())) {
                composable<Timeline> {
                    CollectionScreen(
                        collection("library"), "Library",
                        onOpen = { nav.navigate(Viewer("library", it)) },
                        onAddToAlbum = addToAlbum,
                        subtitle = progress?.let { "Backing up ${minOf(it.done + 1, it.total)} of ${it.total}" },
                        onSubtitle = { nav.navigate(BackupSettings) },
                        actions = {
                            IconButton(onClick = { nav.navigate(BackupSettings) }, modifier = Modifier.testTag("backup")) { Icon(Icons.Filled.CloudUpload, "Backup") }
                            AccountMenu(accounts, onSwitch = { accounts.setCurrent(it); generation++ }, onAdd = { nav.navigate(AddAccount) },
                                onSignOut = { scope.launch { accounts.remove(account); generation++ } })
                        },
                        emptyText = "No photos yet. Turn on Backup to add this phone’s.",
                    )
                }
                composable<Albums> {
                    AlbumsScreen(client, librarySpace, onOpenTrash = {
                        collections.remove("trash") // what was deleted since: load it fresh
                        nav.navigate(Collection("trash", "Trash"))
                    }) { album ->
                        collections.remove("album:${album.id}")
                        nav.navigate(Collection("album:${album.id}", album.title))
                    }
                }
                composable<People> {
                    PeopleScreen(client, librarySpace) { person ->
                        nav.navigate(Collection("person:${person.id}", person.name ?: "Unnamed"))
                    }
                }
                composable<Places> {
                    PlacesScreen(client) { place -> nav.navigate(Collection("place:${place.label}", place.label)) }
                }
                composable<Collection> { e ->
                    val route = e.toRoute<Collection>()
                    val library = collection(route.key)
                    var renaming by remember { mutableStateOf(false) }
                    var deleting by remember { mutableStateOf(false) }
                    CollectionScreen(
                        library, library.albumTitle ?: route.title,
                        onOpen = { nav.navigate(Viewer(route.key, it)) },
                        onAddToAlbum = addToAlbum,
                        onBack = { nav.popBackStack() },
                        emptyText = if (library.isTrash) "Trash is empty. Photos you delete stay here for 30 days." else "Nothing here.",
                        extraMenu = { close ->
                            if (library.albumId != null) {
                                HorizontalDivider()
                                DropdownMenuItem(text = { Text("Rename Album") }, onClick = { close(); renaming = true })
                                DropdownMenuItem(text = { Text("Delete Album") }, onClick = { close(); deleting = true })
                            }
                        },
                    )
                    val albumId = library.albumId
                    if (renaming && albumId != null) {
                        NameDialog("Rename Album", library.albumTitle ?: route.title, "Save", onDismiss = { renaming = false }) { title ->
                            renaming = false
                            scope.launch { runCatching { client.updateAlbum(albumId, title = title) }; library.reload() }
                        }
                    }
                    if (deleting && albumId != null) {
                        AlertDialog(
                            onDismissRequest = { deleting = false },
                            title = { Text("Delete this album?") },
                            text = { Text("Only the album is deleted. Its photos stay in your library.") },
                            confirmButton = {
                                TextButton(onClick = {
                                    deleting = false
                                    scope.launch { runCatching { client.deleteAlbum(albumId) }; collections.remove(route.key); nav.popBackStack() }
                                }) { Text("Delete") }
                            },
                            dismissButton = { TextButton(onClick = { deleting = false }) { Text("Cancel") } },
                        )
                    }
                }
                composable<Viewer> { e ->
                    val route = e.toRoute<Viewer>()
                    ViewerScreen(
                        collection(route.key), route.index,
                        onClose = { nav.popBackStack() },
                        onAddToAlbum = { addToAlbum(it) {} },
                        onOpenAlbum = { id -> collections.remove("album:$id"); nav.navigate(Collection("album:$id", "Album")) },
                        onOpenPerson = { id, name -> collections.remove("person:$id"); nav.navigate(Collection("person:$id", name)) },
                    )
                }
                composable<BackupSettings> { BackupScreen(onBack = { nav.popBackStack() }) }
                composable<AddAccount> { SignInScreen(PhotosIdentity, accounts, onDone = { generation++ }, onCancel = { nav.popBackStack() }) }
            }
        }
        adding?.let { (ids, done) ->
            AddToAlbumSheet(client, librarySpace, ids) {
                adding = null
                done()
                // Albums changed: load them fresh next time.
                collections.keys.filter { it.startsWith("album:") }.forEach { collections.remove(it) }
            }
        }
    }
}

@Composable
private fun AccountMenu(accounts: AccountStore, onSwitch: (Account) -> Unit, onAdd: () -> Unit, onSignOut: () -> Unit) {
    var open by remember { mutableStateOf(false) }
    val list by accounts.accounts.collectAsState()
    val current = accounts.current
    Box {
        IconButton(onClick = { open = true }, modifier = Modifier.testTag("accountMenu")) { Icon(Icons.Filled.AccountCircle, "Accounts") }
        DropdownMenu(open, onDismissRequest = { open = false }) {
            list.forEach { a ->
                DropdownMenuItem(
                    text = { Text("${a.displayName}\n${a.host}") },
                    leadingIcon = { if (a.id == current?.id) Icon(Icons.Filled.Check, null) },
                    onClick = { open = false; if (a.id != current?.id) onSwitch(a) },
                )
            }
            HorizontalDivider()
            DropdownMenuItem(text = { Text("Add account") }, leadingIcon = { Icon(Icons.Filled.PersonAdd, null) }, onClick = { open = false; onAdd() })
            DropdownMenuItem(text = { Text("Sign out") }, leadingIcon = { Icon(Icons.AutoMirrored.Filled.Logout, null) }, onClick = { open = false; onSignOut() })
        }
    }
}
