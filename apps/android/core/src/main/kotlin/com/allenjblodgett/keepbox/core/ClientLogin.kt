package com.allenjblodgett.keepbox.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import java.time.Instant

/**
 * Signing an app in through the browser (ADR-0033): the app never sees a
 * password, and whatever the server uses (password, two-step, single sign-on,
 * a directory) just works. A Custom Tab shows the server's page; afterwards
 * the page sends the browser back to the app's own scheme.
 */
class ClientLogin(private val discovery: Discovery, private val http: OkHttpClient = KeepboxClient.defaultHttp) {
    @Serializable
    data class Started(val loginUrl: String, val code: String, val pollToken: String, val pollUrl: String, val expiresAt: Time)

    @Serializable
    private data class Approved(val token: String, val instanceId: Id)

    @Serializable
    private data class Ended(val status: String)

    private val client = KeepboxClient(discovery.apiBaseUrl, null, http)

    /** [returnUrl] (the app's own scheme) is where the browser goes after the person answers. */
    suspend fun start(clientName: String, returnUrl: String?): Started =
        client.send("POST", "/auth/client-login", body = KeepboxClient.body("clientName" to clientName.take(100), "returnUrl" to returnUrl))

    /** One look: null while waiting; the token once approved (handed over once). */
    suspend fun poll(started: Started): String? = withContext(Dispatchers.IO) {
        val request = client.request("POST", "/auth/client-login/poll", body = KeepboxClient.body("pollToken" to started.pollToken))
        KeepboxClient.execute(http, request).use { response ->
            val body = response.body.string()
            when (response.code) {
                202 -> null
                200 -> {
                    val approved = KeepboxClient.decode<Approved>(body)
                    // The token must come from the installation we discovered (ADR-0002).
                    if (approved.instanceId != discovery.instanceId) throw KeepboxError.ServerChanged()
                    approved.token
                }
                410 -> {
                    val ended = runCatching { KeepboxJson.decodeFromString(Ended.serializer(), body) }.getOrNull()
                    throw if (ended?.status == "denied") KeepboxError.SignInDenied() else KeepboxError.SignInExpired()
                }
                else -> {
                    KeepboxClient.check(response, body)
                    throw KeepboxError.Network("Unexpected answer ${response.code}")
                }
            }
        }
    }

    /** Polls until the person answers, the code expires, or the coroutine is cancelled. */
    suspend fun waitForAnswer(started: Started, everyMillis: Long = 2000): String {
        while (Instant.now() < started.expiresAt) {
            poll(started)?.let { return it }
            delay(everyMillis)
        }
        throw KeepboxError.SignInExpired()
    }
}
