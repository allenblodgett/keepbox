package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.time.Instant

class TransfersTest {
    private var now = 0L
    private fun transfers(keep: Int = 50) = Transfers(keep) { Instant.ofEpochSecond(++now) }

    @Test fun showsProgressThenDone() = runTest {
        val t = transfers()
        val seen = mutableListOf<Float?>()
        val result = t.track("a.pdf", Transfers.Kind.Opening, size = 10) { bytes ->
            seen += t.items.value.single().fraction
            bytes(4)
            seen += t.items.value.single().fraction
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(listOf(0f, 0.4f), seen)
        val done = t.items.value.single()
        assertEquals(Transfers.State.Done, done.state)
        assertEquals(Transfers.Direction.Down, done.direction)
        assertEquals(1f, done.fraction)
    }

    @Test fun unknownSizeHasNoFraction() = runTest {
        val t = transfers()
        t.track("x", Transfers.Kind.InAnotherApp, size = null) { bytes -> bytes(100); assertNull(t.items.value.single().fraction) }
    }

    @Test fun failuresStayUntilDismissedAndCancelledOnesGo() = runTest {
        val t = transfers()
        runCatching { t.track("bad", Transfers.Kind.KeepingOffline, 5) { throw IOException("You’re offline.") } }
        runCatching { t.track("stopped", Transfers.Kind.Opening, 5) { throw CancellationException() } }
        t.track("good", Transfers.Kind.SavedFromAnotherApp, 5) { }
        assertEquals(listOf("bad", "good"), t.items.value.map { it.name })
        assertEquals("You’re offline.", t.items.value.first().error)
        t.clearFinished()
        assertEquals(listOf("bad"), t.items.value.map { it.name })
        t.dismiss(t.items.value.single().id)
        assertTrue(t.items.value.isEmpty())
    }

    @Test fun keepsOnlyTheNewestFinished() = runTest {
        val t = transfers(keep = 3)
        (1..5).forEach { i -> t.track("f$i", Transfers.Kind.Opening, 1) { } }
        assertEquals(listOf("f3", "f4", "f5"), t.items.value.map { it.name })
    }
}
