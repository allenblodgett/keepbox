package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.Instant
import java.util.UUID

/**
 * What's moving between this phone and the server besides the upload queue,
 * for one account: files fetched to open or keep offline, kept copies brought
 * up to date, and other apps opening or saving our files through the system
 * picker. Memory only; the newest [keep] finished ones are remembered.
 */
class Transfers(private val keep: Int = 50, private val clock: () -> Instant = Instant::now) {
    enum class Direction { Up, Down }

    /** Why a file is moving, as the Sync screen says it. */
    enum class Kind(val label: String, val direction: Direction) {
        Opening("Opening", Direction.Down),
        KeepingOffline("Keeping offline", Direction.Down),
        UpdatingOffline("Updating offline copy", Direction.Down),
        InAnotherApp("In another app", Direction.Down),
        SavedFromAnotherApp("Saved from another app", Direction.Up),
    }

    enum class State { Running, Done, Failed }

    data class Transfer(
        val id: UUID,
        val name: String,
        val nodeId: UUID?,
        val kind: Kind,
        /** Bytes, when known. */
        val size: Long?,
        /** 0…1; null when the size isn't known. */
        val fraction: Float?,
        val state: State,
        val startedAt: Instant,
        val finishedAt: Instant? = null,
        val error: String? = null,
    ) {
        val direction: Direction get() = kind.direction
    }

    private val lock = Any()
    private val state = MutableStateFlow<List<Transfer>>(emptyList())

    /** Running ones and the recent finished ones, oldest first. */
    val items: StateFlow<List<Transfer>> = state.asStateFlow()

    /**
     * Runs [work], showing it as a transfer of [name]. [work] reports the bytes
     * moved so far. Failing shows it as failed (and rethrows); cancelled, it
     * just goes away.
     */
    suspend fun <T> track(name: String, kind: Kind, size: Long?, nodeId: UUID? = null, work: suspend (bytes: (Long) -> Unit) -> T): T {
        val known = size?.takeIf { it > 0 }
        val id = UUID.randomUUID()
        change { it + Transfer(id, name, nodeId, kind, size, known?.let { 0f }, State.Running, clock()) }
        val result = try {
            work { bytes ->
                // Whole percents only: the Sync screen needn't redraw on every buffer.
                val fraction = known?.let { (bytes * 100 / it).coerceIn(0, 100) / 100f } ?: return@work
                if (state.value.firstOrNull { it.id == id }?.fraction != fraction) update(id) { it.copy(fraction = fraction) }
            }
        } catch (e: CancellationException) {
            change { list -> list.filter { it.id != id } }
            throw e
        } catch (e: Exception) {
            update(id) { it.copy(state = State.Failed, finishedAt = clock(), error = e.message ?: "It didn’t finish.") }
            throw e
        }
        update(id) { it.copy(state = State.Done, fraction = known?.let { 1f }, finishedAt = clock()) }
        return result
    }

    /** Takes one finished or failed transfer off the list. */
    fun dismiss(id: UUID) = change { list -> list.filter { it.id != id || it.state == State.Running } }

    /** Takes the finished ones off (failed ones stay until dismissed). */
    fun clearFinished() = change { list -> list.filter { it.state != State.Done } }

    private fun update(id: UUID, edit: (Transfer) -> Transfer) = change { list -> list.map { if (it.id == id) edit(it) else it } }

    private fun change(edit: (List<Transfer>) -> List<Transfer>) {
        synchronized(lock) {
            val next = edit(state.value)
            // Only so much history: the oldest finished ones go first.
            val ended = next.filter { it.state != State.Running }
            state.value = if (ended.size <= keep) next else {
                val drop = ended.sortedBy { it.finishedAt }.take(ended.size - keep).map { it.id }.toSet()
                next.filter { it.id !in drop }
            }
        }
    }
}
