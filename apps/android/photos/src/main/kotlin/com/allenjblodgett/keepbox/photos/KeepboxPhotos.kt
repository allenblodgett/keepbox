package com.allenjblodgett.keepbox.photos

import android.app.Application
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PhotoLibrary
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import coil3.disk.DiskCache
import coil3.disk.directory
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.allenjblodgett.keepbox.core.Account
import com.allenjblodgett.keepbox.core.AccountCleanup
import com.allenjblodgett.keepbox.core.AccountStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.SystemAccounts
import com.allenjblodgett.keepbox.ui.AppIdentity

/** Keepbox Photos: the same sign-in as Keepbox Files (Android's account store). */
class KeepboxPhotos : Application(), SingletonImageLoader.Factory {
    lateinit var accounts: AccountStore
        private set

    override fun onCreate() {
        super.onCreate()
        val system = SystemAccounts(this)
        accounts = AccountStore(system, system)
        // Whenever an account goes (signed out here or in Keepbox Files, or the server
        // ended the session), what it left on this phone goes too.
        MainScope().launch {
            accounts.accounts.collect { list -> withContext(Dispatchers.IO) { runCatching { removeSignedOut(list) } } }
        }
    }

    /**
     * A signed-out account's backup record, and (they aren't kept per account) the
     * downloaded originals, previews and thumbnails.
     */
    private fun removeSignedOut(live: List<Account>) {
        AccountCleanup.sweep(File(filesDir, "backup"), live, suffix = ".json")
        if (AccountCleanup.accountsWentAway(getSharedPreferences("keepbox.cleanup", MODE_PRIVATE), live)) {
            PhotoStorage.clearOriginals(this)
            PhotoStorage.clearPreviews(this)
            PhotoStorage.clearThumbnails(this)
        }
    }

    /**
     * Thumbnails (and covers, face crops): renditions carry their version in the URL, so
     * they're cached on disk for good (a generous cache: a library is scrolled a lot).
     * The viewer's previews have their own cache (PhotoStorage.previewLoader).
     */
    override fun newImageLoader(context: PlatformContext): ImageLoader =
        ImageLoader.Builder(context)
            .components { add(OkHttpNetworkFetcherFactory(callFactory = { KeepboxClient.defaultHttp })) }
            .memoryCache { MemoryCache.Builder().maxSizePercent(context, 0.25).build() }
            .diskCache { DiskCache.Builder().directory(PhotoStorage.thumbnailDir(this)).maxSizeBytes(PhotoStorage.THUMBNAIL_LIMIT).build() }
            .build()
}

val PhotosIdentity = AppIdentity(
    name = "Keepbox Photos",
    tagline = "Your photos, on your own server.",
    scheme = "com.allenjblodgett.keepbox.photos",
    icon = Icons.Filled.PhotoLibrary,
)
