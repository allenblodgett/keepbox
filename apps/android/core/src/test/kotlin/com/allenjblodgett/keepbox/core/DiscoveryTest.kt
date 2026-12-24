package com.allenjblodgett.keepbox.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import okhttp3.HttpUrl.Companion.toHttpUrl

class DiscoveryTest {
    private fun candidates(input: String) = ServerDiscovery.candidates(input).map { it.toString() }

    @Test fun httpsFirstAndHttpOnlyNearby() {
        assertEquals(listOf("https://cloud.example.com/"), candidates("cloud.example.com"))
        assertEquals(listOf("https://cloud.example.com/"), candidates("https://cloud.example.com/files?x=1"))
        assertEquals(listOf("https://localhost:3000/", "http://localhost:3000/"), candidates("localhost:3000"))
        assertEquals(listOf("https://192.168.1.20/", "http://192.168.1.20/"), candidates("192.168.1.20"))
        assertEquals(listOf("http://nas.local:8080/"), candidates("http://nas.local:8080"))
    }

    @Test fun rejectsWhatIsntAnAddress() {
        for (input in listOf("", "not a server", "ftp://example.com")) {
            assertThrows(KeepboxError.InvalidServerAddress::class.java) { ServerDiscovery.candidates(input) }
        }
    }

    @Test fun plainHttpOnlyWhenNothingSpeaksTls() {
        assertTrue(ServerDiscovery.mayTryPlainHttp(java.net.ConnectException("refused")))
        assertTrue(ServerDiscovery.mayTryPlainHttp(java.net.SocketTimeoutException()))
        assertTrue(ServerDiscovery.mayTryPlainHttp(javax.net.ssl.SSLException("Unrecognized SSL message, plaintext connection?")))
        assertFalse(ServerDiscovery.mayTryPlainHttp(javax.net.ssl.SSLPeerUnverifiedException("Hostname not verified")))
        assertFalse(ServerDiscovery.mayTryPlainHttp(
            javax.net.ssl.SSLHandshakeException("bad cert").apply { initCause(java.security.cert.CertPathValidatorException("Trust anchor not found")) },
        ))
        assertFalse(ServerDiscovery.mayTryPlainHttp(java.net.UnknownHostException("nas.local")))
        assertFalse(ServerDiscovery.mayTryPlainHttp(null))
    }

    @Test fun saysWhenNotEncrypted() {
        fun discovery(api: String) = Discovery(
            instanceId = java.util.UUID.randomUUID(), name = "n", publicUrl = api, apiBaseUrl = api,
            apiVersions = listOf("v1"), serverVersion = "1",
        )
        assertTrue(ServerDiscovery.isUnencrypted(discovery("http://nas.local/api/v1")))
        assertTrue(ServerDiscovery.isUnencrypted(discovery("http://192.168.1.2:3000/api/v1")))
        assertFalse(ServerDiscovery.isUnencrypted(discovery("http://localhost:3000/api/v1")))
        assertFalse(ServerDiscovery.isUnencrypted(discovery("https://nas.local/api/v1")))
    }

    @Test fun addressesOnlyOnTheHostAskedOrHttpsSubdomains() {
        val https = "https://cloud.example.com/".toHttpUrl()
        val http = "http://nas.local:3000/".toHttpUrl()
        assertTrue(ServerDiscovery.trusted("https://cloud.example.com/api/v1", https))
        assertTrue(ServerDiscovery.trusted("https://api.cloud.example.com/v1", https))
        assertTrue(ServerDiscovery.trusted("wss://cloud.example.com/rt", https))
        assertTrue(ServerDiscovery.trusted(null, https))
        assertFalse(ServerDiscovery.trusted("http://cloud.example.com/api/v1", https))
        assertFalse(ServerDiscovery.trusted("ws://cloud.example.com/rt", https))
        assertFalse(ServerDiscovery.trusted("https://evil.example/api", https))
        assertFalse(ServerDiscovery.trusted("https://cloud.example.com.evil.example/api", https))
        assertFalse(ServerDiscovery.trusted("ftp://cloud.example.com", https))
        assertTrue(ServerDiscovery.trusted("http://nas.local:3000/api/v1", http))
        assertFalse(ServerDiscovery.trusted("http://sub.nas.local/api/v1", http))
    }

    @Test fun knowsLocalHosts() {
        assertTrue(ServerDiscovery.isLocal("10.0.0.5"))
        assertTrue(ServerDiscovery.isLocal("172.20.1.1"))
        assertTrue(ServerDiscovery.isLocal("100.100.1.1")) // Tailscale
        assertFalse(ServerDiscovery.isLocal("8.8.8.8"))
        assertFalse(ServerDiscovery.isLocal("example.com"))
    }
}
