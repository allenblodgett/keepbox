package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.EOFException
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLPeerUnverifiedException

/** Finding an installation from what a person types (as on the iPhone and Mac). */
object ServerDiscovery {
    /**
     * "cloud.example.com", "https://cloud.example.com/files", "localhost:3000" → candidate origins.
     * https first; plain http only for this phone's own network (local development, a LAN box).
     */
    fun candidates(input: String): List<HttpUrl> {
        val trimmed = input.trim()
        if (trimmed.isEmpty() || trimmed.contains(' ')) throw KeepboxError.InvalidServerAddress()
        val explicit = trimmed.contains("://")
        if (explicit && !trimmed.startsWith("http://", true) && !trimmed.startsWith("https://", true)) {
            throw KeepboxError.InvalidServerAddress()
        }
        val parsed = (if (explicit) trimmed else "https://$trimmed").toHttpUrlOrNull() ?: throw KeepboxError.InvalidServerAddress()
        val origin = parsed.newBuilder().encodedPath("/").query(null).fragment(null).username("").password("").build()
        if (explicit || !isLocal(parsed.host)) return listOf(origin)
        val http = origin.newBuilder().scheme("http").port(if (parsed.port == 443) 80 else parsed.port).build()
        return listOf(origin, http)
    }

    /** Hosts where plain http is reasonable to try. */
    fun isLocal(host: String): Boolean {
        val h = host.lowercase().trim('[', ']')
        if (h == "localhost" || h == "::1" || h.endsWith(".local") || h.endsWith(".localhost")) return true
        val n = h.split('.').map { it.toIntOrNull() ?: return false }
        if (n.size != 4) return false
        return n[0] == 10 || n[0] == 127 || (n[0] == 192 && n[1] == 168) ||
            (n[0] == 172 && n[1] in 16..31) || (n[0] == 100 && n[1] in 64..127)
    }

    /**
     * Asks each candidate for its discovery document; the first Keepbox server wins.
     * Plain http is only tried after https found nothing listening with TLS at all;
     * any certificate or TLS problem stops there (it could be someone in between).
     */
    suspend fun discover(input: String, http: OkHttpClient = KeepboxClient.defaultHttp): Discovery = withContext(Dispatchers.IO) {
        var last: KeepboxError = KeepboxError.NotAKeepboxServer()
        for (origin in candidates(input)) {
            val request = Request.Builder().url(origin.resolve(".well-known/cloud-configuration")!!).header("Accept", "application/json").build()
            try {
                KeepboxClient.execute(http, request).use { response ->
                    val body = response.body.string()
                    if (response.code != 200) {
                        last = KeepboxError.NotAKeepboxServer()
                        return@use
                    }
                    val discovery = runCatching { KeepboxJson.decodeFromString(Discovery.serializer(), body) }.getOrNull()
                    if (discovery == null) {
                        last = KeepboxError.NotAKeepboxServer()
                        return@use
                    }
                    if ("v1" !in discovery.apiVersions) throw KeepboxError.UnsupportedServer(discovery.serverVersion)
                    // The token and sign-in go where the document says: only to the host asked, or https
                    // on a subdomain of it, and never from https down to http. Checked before any token exists.
                    if (!trusted(discovery, origin)) {
                        val host = discovery.apiBaseUrl.toHttpUrlOrNull()?.host ?: "unknown"
                        throw KeepboxError.Network("This server asks to send your sign-in to another address ($host). Keepbox won’t.")
                    }
                    return@withContext discovery
                }
            } catch (e: KeepboxError.UnsupportedServer) {
                throw e
            } catch (e: KeepboxError) {
                last = e
                if (origin.isHttps && !mayTryPlainHttp(e.cause)) throw e
            }
        }
        throw last
    }

    /**
     * Whether https failing this way means there's simply no TLS server there
     * (refused, closed, timed out, not speaking TLS), so plain http may be tried.
     * Never after a certificate problem: a server that showed a certificate speaks TLS.
     */
    fun mayTryPlainHttp(error: Throwable?): Boolean {
        if (error == null) return false
        val chain = generateSequence(error) { it.cause }.take(10).toList()
        if (chain.any { it is CertificateException || it is CertPathValidatorException || it is SSLPeerUnverifiedException }) return false
        return when (error) {
            is ConnectException, is SocketTimeoutException, is NoRouteToHostException -> true
            is SSLException -> true // e.g. "Unrecognized SSL message, plaintext connection?"
            is EOFException -> true // closed without a TLS answer
            is UnknownHostException -> false
            is IOException -> error.message?.contains("unexpected end of stream", ignoreCase = true) == true
            else -> false
        }
    }

    /**
     * Whether every address in a discovery document is the host that was asked ([origin]),
     * or https/wss on a subdomain of it, and none goes from https down to http.
     */
    fun trusted(discovery: Discovery, origin: HttpUrl): Boolean =
        listOf(discovery.apiBaseUrl, discovery.publicUrl, discovery.clientLoginUrl, discovery.realtimeUrl).all { trusted(it, origin) }

    fun trusted(advertised: String?, origin: HttpUrl): Boolean {
        if (advertised == null) return true
        val scheme = advertised.substringBefore("://", "").lowercase()
        val secure = scheme == "https" || scheme == "wss"
        if (!secure && scheme != "http" && scheme != "ws") return false
        // OkHttp parses only http(s): read ws(s) addresses as their http(s) twins.
        val parsed = (if (scheme.startsWith("ws")) "http" + advertised.substring(2) else advertised).toHttpUrlOrNull() ?: return false
        if (origin.isHttps && !secure) return false
        val host = parsed.host.lowercase()
        val asked = origin.host.lowercase()
        return host == asked || (secure && host.endsWith(".$asked"))
    }

    /**
     * Whether the app would talk to this server without encryption (http to anything
     * but this phone itself): the sign-in screen says so and asks first.
     */
    fun isUnencrypted(discovery: Discovery): Boolean {
        val url = discovery.apiBaseUrl.toHttpUrlOrNull() ?: return true
        if (url.isHttps) return false
        val host = url.host.lowercase().trim('[', ']')
        return !(host == "localhost" || host.endsWith(".localhost") || host == "::1" || host.startsWith("127."))
    }
}
