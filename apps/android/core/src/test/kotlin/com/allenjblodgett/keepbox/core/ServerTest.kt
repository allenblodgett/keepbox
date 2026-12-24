package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.Serializable
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/** Against the local dev server (scripts/test-core.sh makes a throwaway user); skipped otherwise. */
class ServerTest {
    private val server: String? = System.getenv("KEEPBOX_TEST_SERVER")

    @Serializable
    private data class LoginAnswer(val token: String)

    private suspend fun signIn(): Pair<Discovery, String> {
        val discovery = ServerDiscovery.discover(server!!)
        val body = """{"email":"${System.getenv("KEEPBOX_TEST_EMAIL")}","password":"${System.getenv("KEEPBOX_TEST_PASSWORD")}"}"""
        val request = Request.Builder().url(discovery.apiBaseUrl.trimEnd('/') + "/auth/login")
            .header("Origin", discovery.publicUrl.trimEnd('/'))
            .post(body.toRequestBody("application/json".toMediaType())).build()
        val token = KeepboxClient.defaultHttp.newCall(request).execute().use { KeepboxJson.decodeFromString(LoginAnswer.serializer(), it.body.string()).token }
        return discovery to token
    }

    @Test fun filesUploadsAndTheSyncFeed() = runTest {
        assumeTrue("needs the dev server", server != null)
        val (_, token) = signIn()
        val discovery = ServerDiscovery.discover(server!!)
        val client = KeepboxClient(discovery.apiBaseUrl, token)
        assertTrue(client.me().email.endsWith("@cloud.test"))
        val space = client.spaces().single { it.isPersonal }

        val top = client.createFolder("Android test ${UUID.randomUUID().toString().take(8)}", space.id, null)
        val start = client.syncTree(space.id, top.id)
        assertTrue(start.items.isEmpty())

        // A small file in one request, a 9 MB one in resumable parts.
        val small = File.createTempFile("hello", ".txt").apply { writeText("Hello from Android") }
        val big = File.createTempFile("big", ".bin").apply { writeBytes(ByteArray(9 * 1024 * 1024) { (it * 7).toByte() }) }
        val uploader = Uploader(client)
        val smallId = uploader.upload(small, "hello.txt", Uploader.Destination(space.id, top.id))
        var last = 0.0
        val bigId = uploader.upload(big, "big.bin", Uploader.Destination(space.id, top.id)) { last = it }
        assertNotNull(smallId)
        assertNotNull(bigId)
        assertEquals(1.0, last, 0.0)

        // The feed reports both, with hashes.
        val changes = client.syncChanges(space.id, top.id, start.cursor)
        val nodes = changes.items.mapNotNull { it.node }
        assertEquals(listOf("big.bin", "hello.txt"), nodes.map { it.name }.sorted())
        assertEquals(Uploader.sha256(big), nodes.single { it.name == "big.bin" }.sha256)

        // Download, rename, move to the top, trash.
        val copy = ByteArrayOutputStream()
        client.download(smallId!!, copy)
        assertEquals("Hello from Android", copy.toString(Charsets.UTF_8))
        client.rename(smallId, "renamed.txt")
        client.trash(bigId!!)
        val after = client.syncChanges(space.id, top.id, changes.cursor)
        assertTrue(after.items.any { it.node?.name == "renamed.txt" })
        assertTrue(after.items.any { it.deleted && it.id == bigId })
        val moved = client.move(smallId, null)
        assertNull(moved.parentId)

        // Errors read as the server wrote them.
        val missing = runCatching { client.info(UUID.randomUUID()) }.exceptionOrNull()
        assertTrue(missing is KeepboxError && missing.isHttp(404))

        // The trash: listed, restored, then deleted for good.
        assertTrue(client.trashed(space.id).any { it.id == bigId && it.trashedAt != null })
        assertEquals(bigId, client.restore(bigId).id)
        assertTrue(client.trashed(space.id).none { it.id == bigId })
        client.trash(bigId)
        client.deleteForever(bigId)
        assertTrue(client.trashed(space.id).none { it.id == bigId })

        client.trash(smallId)
        client.trash(top.id)
    }

    @Test fun photosTrashRestoresAndDeletesForGood() = runTest {
        assumeTrue("needs the dev server", server != null)
        val (discovery, token) = signIn()
        val client = KeepboxClient(discovery.apiBaseUrl, token)
        val space = client.spaces().single { it.isPersonal }
        val image = java.awt.image.BufferedImage(8, 8, java.awt.image.BufferedImage.TYPE_INT_RGB)
            .apply { setRGB(0, 0, UUID.randomUUID().hashCode()) } // a new photo each run, not a duplicate
        val file = File.createTempFile("trash", ".png").apply { javax.imageio.ImageIO.write(image, "png", this) }
        val id = Uploader(client).addToLibrary(file, "trash-test.png", space.id, "image/png").assetId!!
        suspend fun inTrash() = client.timeline(TimelineQuery(trashed = true)).items.any { it.id == id }

        client.trashMedia(listOf(id))
        assertTrue(inTrash())
        client.restoreMedia(listOf(id))
        assertTrue(!inTrash())
        assertTrue(client.timeline().items.any { it.id == id })
        client.trashMedia(listOf(id))
        client.deleteMediaForever(listOf(id))
        assertTrue(!inTrash())
    }

    @Test fun browserSignInStartsAndWaits() = runTest {
        assumeTrue("needs the dev server", server != null)
        val login = ClientLogin(ServerDiscovery.discover(server!!))
        val started = login.start("Keepbox tests on Android", "com.allenjblodgett.keepbox.files:/signed-in")
        assertTrue(started.loginUrl.startsWith("http"))
        assertNull(login.poll(started)) // nobody has approved yet
    }

    @Test fun accountsKeepTokensOutOfTheFile() = runTest {
        assumeTrue("needs the dev server", server != null)
        val (discovery, token) = signIn()
        val file = object : AccountFile {
            var text: String? = null
            override fun read() = text
            override fun write(text: String) { this.text = text }
        }
        val tokens = MemoryTokenStore()
        val store = AccountStore(file, tokens)
        val account = store.add(discovery, token)
        assertEquals(account, store.current)
        assertTrue(!file.text!!.contains(token))
        // Adding the same token again keeps the session (no logout of itself).
        store.add(discovery, token)
        assertNotNull(store.client(account)!!.me())
        assertEquals(1, AccountStore(file, tokens).accounts.value.size)
    }
}
