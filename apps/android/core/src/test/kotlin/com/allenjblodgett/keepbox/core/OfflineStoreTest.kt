package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.time.Instant
import java.util.UUID

class OfflineStoreTest {
    @get:Rule val temp = TemporaryFolder()

    private val space = UUID.randomUUID()
    private fun node(name: String = "notes.txt", id: UUID = UUID.randomUUID(), version: UUID? = UUID.randomUUID(), updated: Long = 1000) =
        FileNode(id, space, null, "file", name, 5, "text/plain", version, Instant.ofEpochSecond(1), Instant.ofEpochSecond(updated))

    private fun bytes(text: String): suspend (java.io.OutputStream) -> Unit = { it.write(text.toByteArray()) }

    @Test fun keepsAndRemembersAcrossRestarts() = runTest {
        val root = temp.newFolder("offline")
        val n = node()
        val file = OfflineStore(root).store(n, bytes("hello"))
        assertEquals("hello", file.readText())
        assertEquals("notes.txt", file.name)

        // A new store over the same folder (the app started again) reads the index.
        val again = OfflineStore(root)
        assertTrue(again.isKept(n.id))
        assertEquals(n, again.entry(n.id)!!.node)
        assertEquals("hello", again.localFile(n.id)!!.readText())
        assertEquals(5L, again.bytes())
    }

    @Test fun aFailedDownloadKeepsTheOldCopy() = runTest {
        val store = OfflineStore(temp.newFolder())
        val n = node()
        store.store(n, bytes("old"))
        val newer = n.copy(currentVersionId = UUID.randomUUID())
        runCatching { store.store(newer) { it.write("par".toByteArray()); throw IOException("offline") } }
        assertEquals("old", store.localFile(n.id)!!.readText())
        assertEquals(n.currentVersionId, store.entry(n.id)!!.node.currentVersionId)
        // No half-written leftovers.
        assertEquals(listOf("notes.txt"), File(store.root, n.id.lower).list()!!.toList())
    }

    @Test fun removeAndRemoveAll() = runTest {
        val store = OfflineStore(temp.newFolder())
        val a = node("a.txt")
        val b = node("b.txt")
        store.store(a, bytes("a"))
        store.store(b, bytes("b"))
        store.remove(a.id)
        assertFalse(store.isKept(a.id))
        assertFalse(File(store.root, a.id.lower).exists())
        assertTrue(store.isKept(b.id))
        store.removeAll()
        assertTrue(store.entries.value.isEmpty())
        assertTrue(OfflineStore(store.root).entries.value.isEmpty())
    }

    @Test fun newerMeansADifferentVersion() {
        val n = node()
        assertFalse(OfflineStore.isNewer(n, n.copy(name = "renamed.txt", updatedAt = Instant.ofEpochSecond(2000))))
        assertTrue(OfflineStore.isNewer(n, n.copy(currentVersionId = UUID.randomUUID())))
        // Without version ids, the time decides.
        val bare = n.copy(currentVersionId = null)
        assertFalse(OfflineStore.isNewer(bare, bare))
        assertTrue(OfflineStore.isNewer(bare, bare.copy(updatedAt = Instant.ofEpochSecond(2000))))
    }

    @Test fun aListingFetchesNewerVersionsAndFollowsRenames() = runTest {
        val store = OfflineStore(temp.newFolder())
        val changed = node("changed.txt")
        val renamed = node("before.txt")
        val same = node("same.txt")
        val notKept = node("other.txt")
        listOf(changed, renamed, same).forEach { store.store(it, bytes("v1")) }

        val fetchedNames = mutableListOf<String>()
        val newVersion = changed.copy(currentVersionId = UUID.randomUUID())
        val count = store.sync(listOf(newVersion, renamed.copy(name = "after.txt"), same, notKept)) { n, out ->
            fetchedNames += n.name
            out.write("v2".toByteArray())
        }
        assertEquals(1, count)
        assertEquals(listOf("changed.txt"), fetchedNames)
        assertEquals("v2", store.localFile(changed.id)!!.readText())
        assertEquals(newVersion.currentVersionId, store.entry(changed.id)!!.node.currentVersionId)
        // Renamed: the same bytes, under the new name.
        assertEquals("after.txt", store.localFile(renamed.id)!!.name)
        assertEquals("v1", store.localFile(renamed.id)!!.readText())
        assertFalse(store.isKept(notKept.id))
    }

    @Test fun syncKeepsTheCopyWhenOffline() = runTest {
        val store = OfflineStore(temp.newFolder())
        val n = node()
        store.store(n, bytes("v1"))
        val count = store.sync(listOf(n.copy(currentVersionId = UUID.randomUUID()))) { _, _ -> throw IOException("offline") }
        assertEquals(0, count)
        assertEquals("v1", store.localFile(n.id)!!.readText())
    }

    @Test fun checkingAllOnStart() = runTest {
        val store = OfflineStore(temp.newFolder())
        val gone = node("gone.txt")
        val updated = node("updated.txt")
        store.store(gone, bytes("x"))
        store.store(updated, bytes("v1"))
        val server = mapOf(updated.id to updated.copy(currentVersionId = UUID.randomUUID()))
        val count = store.checkAll(info = { server[it] }) { _, out -> out.write("v2".toByteArray()) }
        assertEquals(1, count)
        assertNull(store.entry(gone.id))
        assertEquals("v2", store.localFile(updated.id)!!.readText())
    }

    @Test fun aMissingCopyIsFetchedAgain() = runTest {
        val store = OfflineStore(temp.newFolder())
        val n = node()
        store.store(n, bytes("v1"))
        store.localFile(n.id)!!.delete()
        assertNull(store.localFile(n.id))
        store.sync(listOf(n)) { _, out -> out.write("again".toByteArray()) }
        assertNotNull(store.localFile(n.id))
        assertEquals("again", store.localFile(n.id)!!.readText())
    }
}
