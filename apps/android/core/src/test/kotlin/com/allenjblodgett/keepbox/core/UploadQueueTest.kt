package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.util.UUID

@OptIn(ExperimentalCoroutinesApi::class)
class UploadQueueTest {
    @get:Rule val temp = TemporaryFolder()

    private val space = UUID.randomUUID()
    private val folder = UUID.randomUUID()

    /** A fake server: each upload waits until the test lets it finish (or fail). */
    private class Server {
        val started = mutableListOf<String>()
        val running = mutableSetOf<String>()
        var most = 0
        val gates = mutableMapOf<String, CompletableDeferred<Exception?>>()
        fun gate(name: String) = gates.getOrPut(name) { CompletableDeferred() }

        suspend fun send(item: UploadQueue.Item, file: File, progress: (Double) -> Unit) {
            started += item.name
            running += item.name
            most = maxOf(most, running.size)
            try {
                progress(0.5)
                gate(item.name).await()?.let { throw it }
            } finally {
                running -= item.name
            }
        }
    }

    private fun TestScope.queue(server: Server, dir: File = temp.newFolder()): UploadQueue {
        val dispatcher = StandardTestDispatcher(testScheduler)
        return UploadQueue(dir, backgroundScope, limit = 3, io = dispatcher) { item, file, progress -> server.send(item, file, progress) }
    }

    private fun UploadQueue.add(name: String) = add(name, "text/plain", space, folder, "Docs") { it.writeText(name) }
    private fun UploadQueue.item(id: UUID) = items.value.first { it.id == id }

    @Test fun threeAtATimeInOrder() = runTest {
        val server = Server()
        val q = queue(server)
        val ids = (1..5).map { q.add("f$it") }
        runCurrent()
        assertEquals(listOf("f1", "f2", "f3"), server.started)
        assertEquals(UploadQueue.State.Uploading, q.item(ids[0]).state)
        assertEquals(0.5, q.item(ids[0]).fraction, 0.0)
        assertEquals(UploadQueue.State.Waiting, q.item(ids[3]).state)
        assertEquals(2L, q.item(ids[3]).size) // copied already

        server.gate("f2").complete(null)
        runCurrent()
        assertEquals(listOf("f1", "f2", "f3", "f4"), server.started)
        assertEquals(UploadQueue.State.Done, q.item(ids[1]).state)

        listOf("f1", "f3", "f4", "f5").forEach { server.gate(it).complete(null) }
        runCurrent()
        assertEquals(3, server.most)
        assertTrue(q.items.value.all { it.state == UploadQueue.State.Done })
    }

    @Test fun cancellingAWaitingOneSendsNothing() = runTest {
        val server = Server()
        val dir = temp.newFolder()
        val q = queue(server, dir)
        val ids = (1..4).map { q.add("f$it") }
        runCurrent()
        q.cancel(ids[3])
        listOf("f1", "f2", "f3").forEach { server.gate(it).complete(null) }
        runCurrent()
        assertFalse("f4" in server.started)
        assertEquals(UploadQueue.State.Cancelled, q.item(ids[3]).state)
        assertEquals(0, dir.list()!!.size) // no copies left
    }

    @Test fun cancellingARunningOneStopsItAndDeletesTheCopy() = runTest {
        val server = Server()
        val dir = temp.newFolder()
        val q = queue(server, dir)
        val id = q.add("big")
        runCurrent()
        assertEquals(setOf("big"), server.running)
        q.cancel(id)
        runCurrent()
        assertTrue(server.running.isEmpty())
        assertEquals(UploadQueue.State.Cancelled, q.item(id).state)
        assertEquals(0, dir.list()!!.size)
        q.clearFinished()
        assertTrue(q.items.value.isEmpty())
    }

    @Test fun aFailedOneKeepsItsCopyForRetry() = runTest {
        val server = Server()
        val dir = temp.newFolder()
        val q = queue(server, dir)
        val id = q.add("a")
        runCurrent()
        server.gate("a").complete(IOException("You’re offline."))
        runCurrent()
        assertEquals(UploadQueue.State.Failed, q.item(id).state)
        assertEquals("You’re offline.", q.item(id).error)
        assertEquals(1, dir.list()!!.size)

        server.gates.remove("a")
        q.retry(id)
        runCurrent()
        assertEquals(UploadQueue.State.Uploading, q.item(id).state)
        server.gate("a").complete(null)
        runCurrent()
        assertEquals(UploadQueue.State.Done, q.item(id).state)
        assertEquals(0, dir.list()!!.size)
    }

    @Test fun dismissingAFailedOneDeletesItsCopy() = runTest {
        val server = Server()
        val dir = temp.newFolder()
        val q = queue(server, dir)
        val id = q.add("a")
        runCurrent()
        server.gate("a").complete(IOException("nope"))
        runCurrent()
        q.dismiss(id)
        assertTrue(q.items.value.isEmpty())
        assertEquals(0, dir.list()!!.size)
    }

    @Test fun aFileThatCantBeReadFails() = runTest {
        val server = Server()
        val q = queue(server)
        val id = q.add("gone", null, space, null, "My files") { throw IOException("Permission denied") }
        runCurrent()
        assertEquals(UploadQueue.State.Failed, q.item(id).state)
        assertTrue(server.started.isEmpty())
    }

    @Test fun finishedUploadsAnnounceTheirFolder() = runTest {
        val server = Server()
        val q = queue(server)
        val seen = mutableListOf<UploadQueue.Changed>()
        backgroundScope.launch(StandardTestDispatcher(testScheduler)) { q.changed.toList(seen) }
        q.add("a")
        runCurrent()
        server.gate("a").complete(null)
        runCurrent()
        assertEquals(listOf(UploadQueue.Changed(space, folder)), seen)
    }

    @Test fun remembersOnlySoManyFinished() = runTest {
        val server = Server()
        val q = UploadQueue(temp.newFolder(), backgroundScope, limit = 3, keep = 2, io = StandardTestDispatcher(testScheduler)) { item, file, progress -> server.send(item, file, progress) }
        val ids = (1..4).map { q.add("f$it") }
        runCurrent()
        (1..4).forEach { server.gate("f$it").complete(null); runCurrent() }
        assertEquals(ids.takeLast(2), q.items.value.map { it.id })
    }
}
