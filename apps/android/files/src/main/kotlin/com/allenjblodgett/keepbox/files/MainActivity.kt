package com.allenjblodgett.keepbox.files

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.allenjblodgett.keepbox.core.AccountStore
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.files.ui.FolderScreen
import com.allenjblodgett.keepbox.ui.KeepboxTheme
import com.allenjblodgett.keepbox.files.ui.SearchScreen
import com.allenjblodgett.keepbox.ui.SignInScreen
import com.allenjblodgett.keepbox.files.ui.SpacesScreen
import com.allenjblodgett.keepbox.files.ui.TrashScreen
import com.allenjblodgett.keepbox.files.ui.OfflineScreen
import com.allenjblodgett.keepbox.files.ui.SyncButton
import com.allenjblodgett.keepbox.files.ui.SyncScreen
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import java.util.UUID

@Serializable object Spaces
@Serializable object Shared
@Serializable object Search
@Serializable object Trash
@Serializable object OfflineStorage
@Serializable object AddAccount
@Serializable object Sync
@Serializable data class Folder(val spaceId: String, val folderId: String?, val title: String, val canEdit: Boolean)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val accounts = (application as KeepboxFiles).accounts
        // Debug builds only, for automated tests: sign in with a token without the browser
        // (adb shell am start -e keepbox.test.server URL -e keepbox.test.token TOKEN).
        if (BuildConfig.DEBUG) {
            val server = intent.getStringExtra("keepbox.test.server")
            val token = intent.getStringExtra("keepbox.test.token")
            if (server != null && token != null) kotlinx.coroutines.runBlocking {
                runCatching { accounts.add(com.allenjblodgett.keepbox.core.ServerDiscovery.discover(server), token) }
            }
        }
        setContent {
            KeepboxTheme {
                // Test tags double as resource ids, so UI tests (and adb) can find controls.
                Surface(Modifier.semantics { testTagsAsResourceId = true }) { FilesApp(accounts) }
            }
        }
    }

    /** Signed in or out in Keepbox Photos meanwhile? */
    override fun onResume() {
        super.onResume()
        (application as KeepboxFiles).accounts.reload()
    }

    /** The sign-in page's return link brings the app back; the poll in progress finishes signing in. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
    }
}

@Composable
fun FilesApp(accounts: AccountStore) {
    val list by accounts.accounts.collectAsState()
    var generation by remember { mutableIntStateOf(0) } // a new account or a switch: start over
    val account = remember(list, generation) { accounts.current }
    val client = remember(account) { account?.let { accounts.client(it) } }

    if (account == null || client == null) {
        SignInScreen(FilesIdentity, accounts, onDone = { generation++ })
        return
    }

    val nav = rememberNavController()
    val scope = rememberCoroutineScope()
    val signedOut: () -> Unit = { accounts.forget(account); generation++ }
    val app = LocalContext.current.applicationContext as KeepboxFiles
    val offline = remember(account) { app.offline(account) }
    val uploads = remember(account) { app.uploads(account) }
    val transfers = remember(account) { app.transfers(account) }
    val syncButton: @Composable () -> Unit = { SyncButton(uploads, transfers) { nav.navigate(Sync) { launchSingleTop = true } } }
    // On start: kept files changed on the server since are fetched again; ones deleted for good go.
    // No connection: it stops quietly, and the copies stay usable.
    LaunchedEffect(client) {
        runCatching {
            offline.checkAll(
                info = { id ->
                    try {
                        client.info(id).node
                    } catch (e: KeepboxError.Http) {
                        if (e.status == 404) null else throw e
                    }
                },
                fetch = FileActions.offlineUpdates(client, transfers),
            )
        }
    }

    androidx.compose.runtime.key(account.id, generation) {
        NavHost(nav, startDestination = Spaces) {
            composable<Spaces> {
                SpacesScreen(
                    client, account.serverName,
                    accountMenu = {
                        AccountMenu(accounts, onSwitch = { accounts.setCurrent(it); generation++ }, onAdd = { nav.navigate(AddAccount) },
                            // Signing out also removes everything this account left on the phone
                            // (KeepboxFiles removes it whenever an account goes, however it went).
                            onSignOut = { scope.launch { uploads.cancelAll(); offline.removeAll(); accounts.remove(account); generation++ } })
                    },
                    onOpenSpace = { space ->
                        nav.navigate(Folder(space.id.toString(), null, if (space.isPersonal) "My files" else space.name, space.canEdit))
                    },
                    onOpenShared = { nav.navigate(Shared) },
                    onOpenTrash = { nav.navigate(Trash) },
                    onOpenOffline = { nav.navigate(OfflineStorage) },
                    onSearch = { nav.navigate(Search) },
                    onSignedOut = signedOut,
                    syncButton = syncButton,
                )
            }
            composable<Folder> { entry ->
                val route = entry.toRoute<Folder>()
                FolderScreen(
                    client, route.title, UUID.fromString(route.spaceId), route.folderId?.let(UUID::fromString), route.canEdit, offline,
                    onOpenFolder = { nav.navigate(Folder(it.spaceId.toString(), it.id.toString(), it.name, route.canEdit)) },
                    onBack = { nav.popBackStack() }, onSignedOut = signedOut,
                    uploads = uploads, transfers = transfers, onOpenSync = { nav.navigate(Sync) { launchSingleTop = true } },
                )
            }
            composable<Shared> {
                FolderScreen(
                    client, "Shared with me", null, null, canEdit = false, offline = offline,
                    // Shared folders: editing rights are checked by the server on each change.
                    onOpenFolder = { nav.navigate(Folder(it.spaceId.toString(), it.id.toString(), it.name, canEdit = true)) },
                    onBack = { nav.popBackStack() }, onSignedOut = signedOut,
                    loadItems = { client.sharedWithMe() },
                    uploads = uploads, transfers = transfers, onOpenSync = { nav.navigate(Sync) { launchSingleTop = true } },
                )
            }
            composable<Trash> {
                TrashScreen(client, onBack = { nav.popBackStack() }, onSignedOut = signedOut)
            }
            composable<OfflineStorage> {
                OfflineScreen(client, offline, onBack = { nav.popBackStack() })
            }
            composable<Search> {
                SearchScreen(
                    client, offline, transfers,
                    onOpenFolder = { nav.navigate(Folder(it.spaceId.toString(), it.id.toString(), it.name, canEdit = true)) },
                    onBack = { nav.popBackStack() }, onSignedOut = signedOut,
                )
            }
            composable<Sync> {
                SyncScreen(
                    uploads, transfers,
                    // Where a finished upload went (you uploaded there, so you may add to it).
                    onOpenFolder = { nav.navigate(Folder(it.spaceId.toString(), it.folderId?.toString(), it.folderName, canEdit = true)) },
                    onBack = { nav.popBackStack() },
                )
            }
            composable<AddAccount> {
                SignInScreen(FilesIdentity, accounts, onDone = { generation++ }, onCancel = { nav.popBackStack() })
            }
        }
    }
}

@Composable
private fun AccountMenu(
    accounts: AccountStore,
    onSwitch: (com.allenjblodgett.keepbox.core.Account) -> Unit,
    onAdd: () -> Unit,
    onSignOut: () -> Unit,
) {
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
            DropdownMenuItem(text = { Text("Sign out") }, leadingIcon = { Icon(Icons.AutoMirrored.Filled.Logout, null) },
                onClick = { open = false; onSignOut() }, modifier = Modifier.testTag("signOut"))
        }
    }
}
