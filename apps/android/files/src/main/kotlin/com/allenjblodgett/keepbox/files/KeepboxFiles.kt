package com.allenjblodgett.keepbox.files

import android.app.Application
import androidx.compose.material.icons.filled.Cloud
import kotlinx.coroutines.launch
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import coil3.disk.DiskCache
import coil3.disk.directory
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.allenjblodgett.keepbox.core.Account
import com.allenjblodgett.keepbox.core.AccountCleanup
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.allenjblodgett.keepbox.core.AccountStore
import com.allenjblodgett.keepbox.core.DownloadCache
import com.allenjblodgett.keepbox.core.KeystoreTokenStore
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.core.Transfers
import com.allenjblodgett.keepbox.core.UploadQueue
import com.allenjblodgett.keepbox.core.Uploader
import com.allenjblodgett.keepbox.core.OfflineStore
import com.allenjblodgett.keepbox.core.PreferencesAccountFile
import com.allenjblodgett.keepbox.core.SystemAccounts
import java.io.File

private const val DOCUMENTS_LIMIT = 1_000_000_000L
private const val DOCUMENTS_MAX_AGE = 7L * 24 * 60 * 60 * 1000

/** The app: one account store for its lifetime (tokens in the Android Keystore). */
class KeepboxFiles : Application(), SingletonImageLoader.Factory {
    lateinit var accounts: AccountStore
        private set

    /** Recently opened files (in the cache, at most 2 GB). */
    val opened: DownloadCache by lazy { DownloadCache(File(cacheDir, "opened")) }

    /** Where every account's kept-offline files are (app storage: the system doesn't clear it). */
    val offlineRoot: File get() = File(filesDir, "offline")

    private val offlineStores = mutableMapOf<String, OfflineStore>()

    /** One account's kept-offline files; one store per account, so its index is read once. */
    fun offline(account: Account): OfflineStore = synchronized(offlineStores) {
        offlineStores.getOrPut(account.id) { OfflineStore(File(offlineRoot, account.id.replace('|', '_'))) }
    }

    /** Work that outlives any screen (uploads). */
    private val appScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.Default)

    private val uploadQueues = mutableMapOf<String, UploadQueue>()

    /**
     * One account's uploads, three at a time, for as long as the app runs.
     * Copies left from an earlier run (the app was stopped mid-upload) go.
     */
    fun uploads(account: Account): UploadQueue = synchronized(uploadQueues) {
        uploadQueues.getOrPut(account.id) {
            val dir = File(cacheDir, "uploading/${account.id.replace('|', '_')}").apply { deleteRecursively() }
            UploadQueue(dir, appScope) { item, file, progress ->
                val client = accounts.client(account) ?: throw KeepboxError.Unauthorized()
                Uploader(client).upload(file, item.name, Uploader.Destination(item.spaceId, item.folderId), item.contentType, progress = progress)
            }
        }
    }

    private val transferLogs = mutableMapOf<String, Transfers>()

    /** One account's downloads (and other apps' saves) for the Sync screen; memory only. */
    fun transfers(account: Account): Transfers = synchronized(transferLogs) { transferLogs.getOrPut(account.id) { Transfers() } }

    /** Thumbnails the list rows show (Coil's own cache, in a known place so Offline & storage can size and clear it). */
    val thumbnailDir: File get() = File(cacheDir, "image_cache")

    /** Thumbnails the system file picker asked for. */
    val providerThumbnailDir: File get() = File(cacheDir, "thumbnails")

    /** Copies of files other apps opened through the system file picker: `<account>/<file id>/<name>`. */
    val documentsRoot: File get() = File(cacheDir, "documents")

    fun documentsDir(account: Account): File = File(documentsRoot, AccountCleanup.dirName(account))

    /**
     * Keeps the picker's copies small: unused for a week, or past 1 GB (least
     * recently used first), they go. [keep] (being opened now) stays.
     */
    fun trimDocuments(keep: File? = null) {
        documentsRoot.listFiles()?.forEach { AccountCleanup.trim(it, DOCUMENTS_LIMIT, DOCUMENTS_MAX_AGE, keep) }
        // Copies from before they were kept per account.
        documentsRoot.listFiles()?.filter { it.name.length == 36 }?.forEach { it.deleteRecursively() }
    }

    /**
     * Everything a signed-out account left in this app: its kept-offline files, the
     * picker's copies, upload copies and queue, and (since they aren't kept per
     * account) the recently opened files and thumbnails. Runs whenever the accounts
     * change: signing out here, the server ending the session, or Keepbox Photos
     * signing out (seen on start and on resume).
     */
    private fun removeSignedOut(live: List<Account>) {
        val ids = live.map { it.id }.toSet()
        synchronized(uploadQueues) { uploadQueues.keys.filter { it !in ids }.forEach { uploadQueues.remove(it)?.cancelAll() } }
        synchronized(offlineStores) { offlineStores.keys.removeAll { it !in ids } }
        synchronized(transferLogs) { transferLogs.keys.removeAll { it !in ids } }
        AccountCleanup.sweep(offlineRoot, live)
        AccountCleanup.sweep(documentsRoot, live)
        AccountCleanup.sweep(File(cacheDir, "uploading"), live)
        if (AccountCleanup.accountsWentAway(getSharedPreferences("keepbox.cleanup", MODE_PRIVATE), live)) {
            opened.clear()
            providerThumbnailDir.deleteRecursively()
            SingletonImageLoader.get(this).let { it.diskCache?.clear(); it.memoryCache?.clear() }
        }
        trimDocuments()
    }

    override fun onCreate() {
        super.onCreate()
        // One sign-in for Keepbox Files and Keepbox Photos (Android's account store);
        // accounts from before that move over once.
        val system = SystemAccounts(this)
        system.adopt(PreferencesAccountFile(this), KeystoreTokenStore(this))
        accounts = AccountStore(system, system)
        // The system file picker shows one place per account: refresh it when they change.
        val roots = android.provider.DocumentsContract.buildRootsUri("$packageName.documents")
        kotlinx.coroutines.MainScope().launch {
            accounts.accounts.collect { list ->
                contentResolver.notifyChange(roots, null)
                withContext(Dispatchers.IO) { runCatching { removeSignedOut(list) } }
            }
        }
    }

    /** Thumbnails load through the same HTTP client (requests carry the account's token). */
    override fun newImageLoader(context: PlatformContext): ImageLoader =
        ImageLoader.Builder(context)
            .components { add(OkHttpNetworkFetcherFactory(callFactory = { KeepboxClient.defaultHttp })) }
            .diskCache { DiskCache.Builder().directory(thumbnailDir).build() } // Coil's default place and size
            .build()
}

/** Keepbox Files as the sign-in screen shows it. */
val FilesIdentity = com.allenjblodgett.keepbox.ui.AppIdentity(
    name = "Keepbox Files",
    tagline = "Your files, on your own server.",
    scheme = "com.allenjblodgett.keepbox.files",
    icon = androidx.compose.material.icons.Icons.Filled.Cloud,
)
