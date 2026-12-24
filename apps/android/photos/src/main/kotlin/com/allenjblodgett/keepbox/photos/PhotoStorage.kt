package com.allenjblodgett.keepbox.photos

import android.content.Context
import coil3.ImageLoader
import coil3.SingletonImageLoader
import coil3.disk.DiskCache
import coil3.disk.directory
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.allenjblodgett.keepbox.core.KeepboxClient
import com.allenjblodgett.keepbox.core.directoryBytes
import com.allenjblodgett.keepbox.core.pruneLeastRecentlyUsed
import java.io.File

/**
 * What Keepbox Photos keeps on this phone, each in its own place so Storage can
 * size and clear it: thumbnails (the grids, Coil's main cache, up to 1 GB),
 * previews (the viewer's big images, a second cache, up to 512 MB) and
 * originals (downloaded to send a copy, up to 1 GB, the oldest go first).
 */
object PhotoStorage {
    const val THUMBNAIL_LIMIT = 1L shl 30
    const val PREVIEW_LIMIT = 512L shl 20
    const val ORIGINAL_LIMIT = 1L shl 30

    fun thumbnailDir(context: Context) = File(context.cacheDir, "renditions")
    fun previewDir(context: Context) = File(context.cacheDir, "previews")
    fun originalDir(context: Context) = File(context.cacheDir, "shared")

    @Volatile private var previews: ImageLoader? = null

    /**
     * The viewer's previews and posters load through their own loader, so a few
     * hundred big images don't push thousands of grid thumbnails out of theirs.
     */
    fun previewLoader(context: Context): ImageLoader = previews ?: synchronized(this) {
        previews ?: ImageLoader.Builder(context.applicationContext)
            .components { add(OkHttpNetworkFetcherFactory(callFactory = { KeepboxClient.defaultHttp })) }
            .memoryCache { MemoryCache.Builder().maxSizePercent(context, 0.15).build() }
            .diskCache { DiskCache.Builder().directory(previewDir(context)).maxSizeBytes(PREVIEW_LIMIT).build() }
            .build()
            .also { previews = it }
    }

    data class Usage(val originals: Long, val previews: Long, val thumbnails: Long) {
        val total get() = originals + previews + thumbnails
    }

    /** Sizes on disk (call off the main thread). */
    fun usage(context: Context) = Usage(
        originals = directoryBytes(originalDir(context)),
        previews = directoryBytes(previewDir(context)),
        thumbnails = directoryBytes(thumbnailDir(context)),
    )

    fun clearOriginals(context: Context) {
        originalDir(context).deleteRecursively()
    }

    fun clearPreviews(context: Context) {
        previewLoader(context).let { it.diskCache?.clear(); it.memoryCache?.clear() }
    }

    fun clearThumbnails(context: Context) {
        SingletonImageLoader.get(context).let { it.diskCache?.clear(); it.memoryCache?.clear() }
    }

    /** After an original is downloaded: the oldest others go once they're past the limit. */
    fun pruneOriginals(context: Context, keep: File) = pruneLeastRecentlyUsed(originalDir(context), ORIGINAL_LIMIT, keep)
}
