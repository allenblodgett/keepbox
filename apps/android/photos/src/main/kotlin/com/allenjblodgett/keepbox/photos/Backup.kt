package com.allenjblodgett.keepbox.photos

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ContentUris
import android.content.Context
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.core.app.NotificationCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.allenjblodgett.keepbox.core.Account
import com.allenjblodgett.keepbox.core.AccountStore
import com.allenjblodgett.keepbox.core.KeepboxError
import com.allenjblodgett.keepbox.core.SystemAccounts
import com.allenjblodgett.keepbox.core.Uploader
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import com.allenjblodgett.keepbox.core.KeepboxJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Camera backup (as on the iPhone): this phone's photos (and videos, if wanted)
 * go into the personal library as their originals, oldest first; the server
 * skips what it already has. A record per account remembers what's done.
 */
object Backup {
    private const val NOW = "backup-now"
    private const val PERIODIC = "backup-periodic"
    private const val ON_NEW_MEDIA = "backup-on-new-media"

    data class Settings(val enabled: Boolean, val includeVideos: Boolean, val wifiOnly: Boolean)

    fun settings(context: Context): Settings {
        val p = context.getSharedPreferences("backup", Context.MODE_PRIVATE)
        return Settings(p.getBoolean("enabled", false), p.getBoolean("videos", true), p.getBoolean("wifiOnly", true))
    }

    fun save(context: Context, settings: Settings) {
        context.getSharedPreferences("backup", Context.MODE_PRIVATE).edit()
            .putBoolean("enabled", settings.enabled).putBoolean("videos", settings.includeVideos)
            .putBoolean("wifiOnly", settings.wifiOnly).apply()
        schedule(context)
    }

    private fun constraints(settings: Settings) = Constraints.Builder()
        .setRequiredNetworkType(if (settings.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
        .setRequiresBatteryNotLow(true)
        .build()

    /** Hourly, plus whenever a new photo or video arrives, plus at once when turned on. */
    fun schedule(context: Context) {
        val work = WorkManager.getInstance(context)
        val settings = settings(context)
        if (!settings.enabled) {
            listOf(NOW, PERIODIC, ON_NEW_MEDIA).forEach { work.cancelUniqueWork(it) }
            return
        }
        work.enqueueUniquePeriodicWork(
            PERIODIC, ExistingPeriodicWorkPolicy.UPDATE,
            PeriodicWorkRequestBuilder<BackupWorker>(1, TimeUnit.HOURS).setConstraints(constraints(settings)).build(),
        )
        watchForNewMedia(context)
        runNow(context)
    }

    fun runNow(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            NOW, ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<BackupWorker>().setConstraints(constraints(settings(context))).addTag(NOW).build(),
        )
    }

    /** A new photo or video starts a run (WorkManager watches the media store). */
    fun watchForNewMedia(context: Context) {
        val settings = settings(context)
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(if (settings.wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(5, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            ON_NEW_MEDIA, ExistingWorkPolicy.REPLACE,
            OneTimeWorkRequestBuilder<BackupWorker>().setConstraints(constraints).addTag(ON_NEW_MEDIA).build(),
        )
    }

    /** What's been backed up for an account: media store id → asset id (or "duplicate"). */
    class Record(context: Context, account: Account) {
        private val file = File(context.filesDir, "backup/${account.id.replace('|', '_')}.json")
        private val serializer = MapSerializer(String.serializer(), String.serializer())
        val done: MutableMap<String, String> =
            runCatching { KeepboxJson.decodeFromString(serializer, file.readText()).toMutableMap() }.getOrDefault(mutableMapOf())

        fun save() {
            file.parentFile!!.mkdirs()
            val temp = File(file.path + ".tmp")
            temp.writeText(KeepboxJson.encodeToString(serializer, done))
            temp.renameTo(file)
        }
    }

    /** One photo or video on the phone. */
    data class Item(val key: String, val uri: Uri, val name: String, val mime: String?, val taken: Long, val size: Long)

    /** Everything on the phone, oldest first. */
    fun scan(context: Context, includeVideos: Boolean): List<Item> {
        val items = mutableListOf<Item>()
        val sources = buildList {
            add(MediaStore.Images.Media.EXTERNAL_CONTENT_URI to "image")
            if (includeVideos) add(MediaStore.Video.Media.EXTERNAL_CONTENT_URI to "video")
        }
        for ((collection, kind) in sources) {
            val projection = arrayOf(
                MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE,
                MediaStore.MediaColumns.DATE_TAKEN, MediaStore.MediaColumns.DATE_MODIFIED, MediaStore.MediaColumns.SIZE,
            )
            context.contentResolver.query(collection, projection, null, null, null)?.use { c ->
                while (c.moveToNext()) {
                    val id = c.getLong(0)
                    val taken = c.getLong(3).takeIf { it > 0 } ?: (c.getLong(4) * 1000)
                    items += Item("$kind:$id", ContentUris.withAppendedId(collection, id), c.getString(1) ?: "$kind-$id", c.getString(2), taken, c.getLong(5))
                }
            }
        }
        return items.sortedBy { it.taken }
    }
}

/** How many photos back up at once. */
private const val BACKUP_AT_ONCE = 3

class BackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val settings = Backup.settings(applicationContext)
        if (!settings.enabled) return Result.success()
        // Watch again for the next new photo (a content trigger fires once).
        if (tags.contains("backup-on-new-media")) Backup.watchForNewMedia(applicationContext)

        val system = SystemAccounts(applicationContext)
        val accounts = AccountStore(system, system)
        val account = accounts.current ?: return Result.success()
        val client = accounts.client(account) ?: return Result.success()
        val record = Backup.Record(applicationContext, account)
        val all = Backup.scan(applicationContext, settings.includeVideos)
        val pending = all.filter { it.key !in record.done }
        if (pending.isEmpty()) {
            setProgress(workDataOf("done" to all.size, "total" to all.size))
            return Result.success()
        }
        if (pending.size > 3) setForeground(foreground(all.size - pending.size, all.size, pending.first().name))

        val library = try {
            client.spaces().firstOrNull { it.isPersonal } ?: return Result.failure()
        } catch (_: KeepboxError.Unauthorized) {
            return Result.success()
        } catch (_: KeepboxError) {
            return Result.retry()
        }
        val uploader = Uploader(client)
        val lock = Any()
        var done = all.size - pending.size
        var skipped = 0
        var stop: Result? = null
        // What's sending now, by media key: its name and the fraction sent.
        val sending = linkedMapOf<String, Pair<String, Double>>()
        val status = MutableStateFlow(Status(done, emptyList()))
        fun report() { status.value = synchronized(lock) { Status(done, sending.values.toList()) } }

        coroutineScope {
            // One reporter, so three uploads' progress doesn't flood WorkManager (it keeps only the latest).
            val reporter = launch {
                status.collect { now ->
                    setProgress(workDataOf(
                        "done" to now.done, "total" to all.size,
                        "name" to now.sending.firstOrNull()?.first,
                        "names" to now.sending.map { it.first }.toTypedArray(),
                        "fractions" to now.sending.map { it.second }.toDoubleArray(),
                    ))
                    if (pending.size > 3) setForeground(foreground(now.done, all.size, now.sending.joinToString(", ") { it.first }))
                    delay(250)
                }
            }
            val running = mutableListOf<Job>()
            // Three at a time, oldest first.
            val turns = Semaphore(BACKUP_AT_ONCE)
            for (item in pending) {
                turns.acquire()
                if (isStopped || synchronized(lock) { stop } != null) {
                    turns.release()
                    break
                }
                synchronized(lock) { sending[item.key] = item.name to 0.0 }
                report()
                val job = launch(start = CoroutineStart.LAZY) {
                    // Its own copy: two photos can share a name.
                    val temp = File(applicationContext.cacheDir, "backup/${item.key.replace(':', '_')}")
                    try {
                        temp.parentFile!!.mkdirs()
                        withContext(Dispatchers.IO) { copyOriginal(item, temp) }
                        // The library dates photos without EXIF dates by the file's time.
                        temp.setLastModified(item.taken)
                        val result = uploader.addToLibrary(temp, item.name, library.id, item.mime) { fraction ->
                            synchronized(lock) { if (item.key in sending) sending[item.key] = item.name to fraction }
                            report()
                        }
                        synchronized(lock) {
                            record.done[item.key] = result.assetId?.toString() ?: result.outcome.name.lowercase()
                            record.save()
                            done++
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        val halt = when (e) {
                            is KeepboxError.Unauthorized -> Result.success()
                            is KeepboxError.Offline, is KeepboxError.Network -> Result.retry()
                            else -> null
                        }
                        if (halt == null) {
                            synchronized(lock) { skipped++ } // this one failed (damaged, too large…): next run tries again
                        } else {
                            // Signed out or no connection: the others won't fare better.
                            synchronized(lock) { if (stop == null) stop = halt }
                            val self = coroutineContext[Job]
                            synchronized(lock) { running.toList() }.filter { it != self }.forEach { it.cancel() }
                        }
                    } finally {
                        temp.delete()
                        synchronized(lock) { sending.remove(item.key) }
                        report()
                        turns.release()
                    }
                }
                synchronized(lock) { running += job }
                job.start()
            }
            synchronized(lock) { running.toList() }.joinAll()
            reporter.cancel()
        }
        stop?.let { return it }
        setProgress(workDataOf("done" to done, "total" to all.size, "skipped" to skipped))
        return Result.success(workDataOf("done" to done, "total" to all.size, "skipped" to skipped))
    }

    /** Backed up so far, and what's sending now (name, fraction). */
    private data class Status(val done: Int, val sending: List<Pair<String, Double>>)

    /** The original as taken, location included where allowed (else what the system gives). */
    private fun copyOriginal(item: Backup.Item, to: File) {
        val resolver = applicationContext.contentResolver
        val original = MediaStore.setRequireOriginal(item.uri)
        val input = runCatching { resolver.openInputStream(original) }.getOrNull() ?: resolver.openInputStream(item.uri)
        input!!.use { source -> to.outputStream().use { source.copyTo(it) } }
    }

    private fun foreground(done: Int, total: Int, name: String): ForegroundInfo {
        val manager = applicationContext.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("backup", "Backup", NotificationManager.IMPORTANCE_LOW))
        val notification = NotificationCompat.Builder(applicationContext, "backup")
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("Backing up photos")
            .setContentText("$done of $total · $name")
            .setProgress(total, done, false)
            .setOngoing(true)
            .setSilent(true)
            .build()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(1, notification)
        }
    }
}
