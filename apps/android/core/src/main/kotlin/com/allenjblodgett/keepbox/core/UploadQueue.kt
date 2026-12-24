package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.time.Instant
import java.util.UUID

/**
 * Uploads waiting their turn, for one account: at most [limit] send at once,
 * the rest start in the order they were added. Each picked file is copied into
 * [dir] when it's added (the app's permission to read it may not last), and
 * the copy stays until it's sent, or until a failed one is dismissed (so Retry
 * has something to send). Lives as long as the app, not a screen.
 */
class UploadQueue(
    private val dir: File,
    private val scope: CoroutineScope,
    private val limit: Int = 3,
    /** Finished ones remembered (the oldest go first). */
    private val keep: Int = 50,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    /** Sends one file; [progress] gets the fraction sent (0…1). */
    private val send: suspend (item: Item, file: File, progress: (Double) -> Unit) -> Unit,
) {
    enum class State { Waiting, Uploading, Done, Failed, Cancelled }

    /** One upload as the Sync screen shows it. */
    data class Item(
        val id: UUID,
        val name: String,
        val contentType: String?,
        val spaceId: UUID,
        val folderId: UUID?,
        /** The destination folder's name, for showing. */
        val folderName: String,
        /** Bytes; 0 until the copy is made. */
        val size: Long = 0,
        val fraction: Double = 0.0,
        val state: State = State.Waiting,
        val error: String? = null,
        /** When it finished, failed or was cancelled. */
        val finishedAt: Instant? = null,
    ) {
        val isActive: Boolean get() = state == State.Waiting || state == State.Uploading
        val isFinished: Boolean get() = state == State.Done || state == State.Cancelled
    }

    /** A folder whose contents changed (an upload finished into it). */
    data class Changed(val spaceId: UUID, val folderId: UUID?)

    private class Entry(var item: Item, var file: File? = null, var ready: Boolean = false, var job: Job? = null)

    private val lock = Any()
    private val entries = mutableListOf<Entry>()
    private val state = MutableStateFlow<List<Item>>(emptyList())
    private val changes = MutableSharedFlow<Changed>(extraBufferCapacity = 64)
    private val copies = Channel<Pair<UUID, suspend (File) -> Unit>>(Channel.UNLIMITED)

    /** Every upload this session, in the order added. */
    val items: StateFlow<List<Item>> = state.asStateFlow()

    /** Folders an upload just finished into: a screen showing one loads it again. */
    val changed: SharedFlow<Changed> = changes.asSharedFlow()

    init {
        // One copy at a time, in order: uploads then become ready in the order added.
        scope.launch(io) {
            for ((id, copy) in copies) prepare(id, copy)
        }
    }

    /**
     * Adds a file to send into a folder ([folderId] null: the space's top level).
     * [copy] writes its contents to the file it's given (off the main thread).
     */
    fun add(name: String, contentType: String?, spaceId: UUID, folderId: UUID?, folderName: String, copy: suspend (File) -> Unit): UUID {
        val item = Item(UUID.randomUUID(), name, contentType, spaceId, folderId, folderName)
        synchronized(lock) {
            entries += Entry(item)
            publish()
        }
        copies.trySend(item.id to copy)
        return item.id
    }

    /** Stops one: a waiting one never sends anything; one sending stops, and its copy goes. */
    fun cancel(id: UUID) {
        synchronized(lock) {
            val entry = entries.firstOrNull { it.item.id == id } ?: return
            when (entry.item.state) {
                State.Waiting -> {
                    entry.item = entry.item.copy(state = State.Cancelled, finishedAt = Instant.now())
                    discard(entry)
                }
                State.Uploading -> entry.job?.cancel() // it marks itself cancelled
                else -> return
            }
            publish()
        }
    }

    /** Tries a failed one again, after everything already waiting. */
    fun retry(id: UUID) {
        synchronized(lock) {
            val entry = entries.firstOrNull { it.item.id == id && it.item.state == State.Failed } ?: return
            entries.remove(entry)
            entries += entry
            if (entry.file?.exists() == true) {
                entry.ready = true
                entry.item = entry.item.copy(state = State.Waiting, fraction = 0.0, error = null, finishedAt = null)
            } else {
                entry.item = entry.item.copy(error = "The file is no longer on this phone. Upload it again.")
            }
            pump()
            publish()
        }
    }

    /** Takes one off the list (stopping it first if it hasn't finished). */
    fun dismiss(id: UUID) {
        synchronized(lock) {
            val entry = entries.firstOrNull { it.item.id == id } ?: return
            entry.job?.cancel()
            entry.item = entry.item.copy(state = State.Cancelled)
            discard(entry)
            entries.remove(entry)
            publish()
        }
    }

    /** Takes the finished ones (done or cancelled) off the list. */
    fun clearFinished() {
        synchronized(lock) {
            entries.removeAll { it.item.isFinished }
            publish()
        }
    }

    /** Stops everything and deletes the copies (signing out). */
    fun cancelAll() {
        synchronized(lock) {
            entries.forEach { it.job?.cancel(); discard(it) }
            entries.clear()
            publish()
        }
    }

    private suspend fun prepare(id: UUID, copy: suspend (File) -> Unit) {
        synchronized(lock) { if (entries.none { it.item.id == id && it.item.state == State.Waiting }) return }
        val file = File(dir, id.toString())
        val failure = try {
            withContext(io) {
                dir.mkdirs()
                copy(file)
            }
            null
        } catch (e: CancellationException) {
            file.delete()
            throw e
        } catch (e: Exception) {
            file.delete()
            e.message ?: "Couldn’t read the file."
        }
        synchronized(lock) {
            val entry = entries.firstOrNull { it.item.id == id }
            if (entry == null || entry.item.state != State.Waiting) {
                file.delete() // cancelled while it was being copied
                return
            }
            if (failure != null) {
                entry.item = entry.item.copy(state = State.Failed, error = failure, finishedAt = Instant.now())
            } else {
                entry.file = file
                entry.ready = true
                entry.item = entry.item.copy(size = file.length())
            }
            pump()
            publish()
        }
    }

    /** Starts waiting uploads, oldest first, while there's room. Called holding [lock]. */
    private fun pump() {
        var running = entries.count { it.item.state == State.Uploading }
        for (entry in entries) {
            if (running >= limit) break
            if (entry.item.state != State.Waiting || !entry.ready) continue
            entry.item = entry.item.copy(state = State.Uploading, fraction = 0.0)
            entry.job = scope.launch(io) { run(entry) }
            running++
        }
    }

    private suspend fun run(entry: Entry) {
        val file = entry.file!!
        val item = synchronized(lock) { entry.item }
        val next = try {
            send(item, file) { fraction -> update(entry) { it.copy(fraction = fraction.coerceIn(0.0, 1.0)) } }
            file.delete()
            item.copy(state = State.Done, fraction = 1.0, finishedAt = Instant.now())
        } catch (e: CancellationException) {
            file.delete()
            item.copy(state = State.Cancelled, finishedAt = Instant.now())
        } catch (e: Exception) {
            item.copy(state = State.Failed, error = e.message ?: "The upload failed.", finishedAt = Instant.now())
        }
        synchronized(lock) {
            entry.job = null
            if (entry.item.state == State.Uploading) entry.item = next.copy(size = entry.item.size)
            if (next.state != State.Failed) entry.file = null
            pump()
            publish()
        }
        if (next.state == State.Done) changes.tryEmit(Changed(item.spaceId, item.folderId))
    }

    private fun update(entry: Entry, change: (Item) -> Item) {
        synchronized(lock) {
            if (entry.item.state != State.Uploading) return
            entry.item = change(entry.item)
            publish()
        }
    }

    private fun discard(entry: Entry) {
        entry.file?.delete()
        entry.file = null
        entry.ready = false
    }

    private fun publish() {
        // Only so much history: the oldest finished ones go.
        val finished = entries.filter { it.item.isFinished }
        if (finished.size > keep) entries.removeAll(finished.sortedBy { it.item.finishedAt }.take(finished.size - keep).toSet())
        state.value = entries.map { it.item }
    }
}
