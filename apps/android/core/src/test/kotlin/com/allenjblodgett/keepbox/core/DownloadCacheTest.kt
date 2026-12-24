package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.UUID

class DownloadCacheTest {
    @get:Rule val temp = TemporaryFolder()

    private fun node(name: String, id: UUID = UUID.randomUUID(), version: UUID = UUID.randomUUID()) =
        FileNode(id, UUID.randomUUID(), null, "file", name, null, null, version, Instant.EPOCH, Instant.EPOCH)

    private fun bytes(n: Int): suspend (java.io.OutputStream) -> Unit = { it.write(ByteArray(n)) }

    @Test fun theSameVersionIsntDownloadedTwice() = runTest {
        val cache = DownloadCache(temp.newFolder())
        val n = node("a.pdf")
        var fetches = 0
        cache.get(n) { fetches++; it.write(1) }
        cache.get(n) { fetches++; it.write(1) }
        assertEquals(1, fetches)
        assertEquals(1, cache.count())
    }

    @Test fun aNewerVersionReplacesTheOlder() = runTest {
        val cache = DownloadCache(temp.newFolder())
        val v1 = node("a.pdf")
        val old = cache.get(v1, bytes(10))
        val v2 = v1.copy(currentVersionId = UUID.randomUUID())
        val new = cache.get(v2, bytes(20))
        assertFalse(old.exists())
        assertTrue(new.exists())
        assertEquals(1, cache.count())
        assertEquals(20L, cache.bytes())
    }

    @Test fun aFailedDownloadLeavesTheOlderVersion() = runTest {
        val cache = DownloadCache(temp.newFolder())
        val v1 = node("a.pdf")
        val old = cache.get(v1, bytes(10))
        runCatching { cache.get(v1.copy(currentVersionId = UUID.randomUUID())) { throw IOException("offline") } }
        assertTrue(old.exists())
        assertEquals(1, cache.count())
    }

    @Test fun prunesLeastRecentlyUsedPastTheLimit() = runTest {
        val cache = DownloadCache(temp.newFolder(), limit = 250)
        val a = cache.get(node("a"), bytes(100))
        val b = cache.get(node("b"), bytes(100))
        a.setLastModified(1_000_000) // a: used longest ago
        b.setLastModified(2_000_000)
        val c = cache.get(node("c"), bytes(100)) // 300 > 250: a goes
        assertFalse(a.exists())
        assertTrue(b.exists())
        assertTrue(c.exists())
        assertEquals(200L, cache.bytes())
    }

    @Test fun neverPrunesTheFileJustAskedFor() = runTest {
        val cache = DownloadCache(temp.newFolder(), limit = 50)
        val a = cache.get(node("a"), bytes(30))
        a.setLastModified(1_000_000)
        val big = cache.get(node("big"), bytes(100))
        assertTrue(big.exists())
        assertFalse(a.exists())
    }

    @Test fun openingAgainCountsAsRecentUse() = runTest {
        val cache = DownloadCache(temp.newFolder(), limit = 250)
        val na = node("a")
        val a = cache.get(na, bytes(100))
        val b = cache.get(node("b"), bytes(100))
        a.setLastModified(1_000_000)
        b.setLastModified(2_000_000)
        cache.get(na, bytes(100)) // opened again: now the most recent
        cache.get(node("c"), bytes(100))
        assertTrue(a.exists())
        assertFalse(b.exists())
    }

    @Test fun clearAndSizes() = runTest {
        val root = temp.newFolder()
        val cache = DownloadCache(File(root, "opened"))
        assertEquals(0L, cache.bytes())
        cache.get(node("a"), bytes(7))
        assertEquals(7L, cache.bytes())
        cache.clear()
        assertEquals(0, cache.count())
        assertEquals(0L, directoryBytes(File(root, "opened")))
    }

    @Test fun namesAreOnePathSegment() {
        assertEquals("a_b", safeFileName("a/b"))
        assertEquals("_..", safeFileName(".."))
        assertEquals("_.", safeFileName("."))
        assertEquals("_...", safeFileName("..."))
        assertEquals("a_b_c_d", safeFileName("a\\b\u0000c\nd"))
        assertEquals("id.jpg", safeFileName(null, "id.jpg"))
        assertEquals("id", safeFileName("  ", "id"))
        assertEquals(".env", safeFileName(".env"))
        val long = "é".repeat(300) + ".jpeg"
        val short = safeFileName(long)
        assertTrue(short.toByteArray().size <= MAX_FILE_NAME_BYTES)
        assertTrue(short.endsWith(".jpeg"))
    }

    @Test fun serverNamesStayInTheirFolder() {
        val dir = File(temp.newFolder(), "shared/asset").apply { mkdirs() }
        for (name in listOf("..", ".", "../../shared_prefs/x.xml", "/etc/passwd", "a/../../b", null)) {
            val file = safeChild(dir, name, "fallback")
            assertEquals(dir.canonicalFile, file.canonicalFile.parentFile)
        }
    }
}
