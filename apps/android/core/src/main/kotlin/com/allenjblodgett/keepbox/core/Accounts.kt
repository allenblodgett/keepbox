package com.allenjblodgett.keepbox.core

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import java.security.KeyStore
import java.time.Instant
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * One person on one installation. Accounts are keyed by the installation's id,
 * so two servers (or one server under two addresses) never mix.
 */
@Serializable
data class Account(
    val instanceId: Id,
    val serverName: String,
    val publicUrl: String,
    val apiBaseUrl: String,
    val userId: Id,
    val email: String,
    val displayName: String,
    val addedAt: Time = Instant.now(),
) {
    val id: String get() = "${instanceId.lower}|${userId.lower}"
    val host: String get() = publicUrl.removePrefix("https://").removePrefix("http://").trimEnd('/')

    companion object {
        fun from(discovery: Discovery, user: User) = Account(
            discovery.instanceId, discovery.name, discovery.publicUrl, discovery.apiBaseUrl,
            user.id, user.email, user.displayName,
        )
    }
}

/** Where session tokens live: the Android Keystore on a phone, memory in tests. Never plain files. */
interface TokenStore {
    fun get(accountId: String): String?
    fun set(accountId: String, token: String)
    fun remove(accountId: String)
}

class MemoryTokenStore : TokenStore {
    private val tokens = mutableMapOf<String, String>()
    override fun get(accountId: String) = tokens[accountId]
    override fun set(accountId: String, token: String) { tokens[accountId] = token }
    override fun remove(accountId: String) { tokens.remove(accountId) }
}

/**
 * Tokens encrypted with an AES key that never leaves the Android Keystore; the
 * ciphertext sits in app-private preferences (excluded from backups).
 */
class KeystoreTokenStore(context: Context) : TokenStore {
    private val prefs = context.getSharedPreferences("keepbox.tokens", Context.MODE_PRIVATE)
    private val alias = "keepbox.tokens"

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(alias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    override fun get(accountId: String): String? {
        val stored = prefs.getString(accountId, null) ?: return null
        return runCatching {
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
            String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8)
        }.getOrNull()
    }

    override fun set(accountId: String, token: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(token.toByteArray(Charsets.UTF_8))
        prefs.edit().putString(accountId, Base64.encodeToString(sealed, Base64.NO_WRAP)).apply()
    }

    override fun remove(accountId: String) {
        prefs.edit().remove(accountId).apply()
    }
}

/** Where the (non-secret) account list is kept. */
interface AccountFile {
    fun read(): String?
    fun write(text: String)
}

class PreferencesAccountFile(context: Context) : AccountFile {
    private val prefs = context.getSharedPreferences("keepbox.accounts", Context.MODE_PRIVATE)
    override fun read(): String? = prefs.getString("accounts", null)
    override fun write(text: String) { prefs.edit().putString("accounts", text).apply() }
}

/**
 * The accounts on this phone and which one is in use. An account whose token
 * can't be read for a moment is kept, not forgotten; it just has no client
 * until it can be read.
 */
class AccountStore(
    private val file: AccountFile,
    private val tokens: TokenStore,
    private val http: OkHttpClient = KeepboxClient.defaultHttp,
) {
    @Serializable
    private data class State(val accounts: List<Account> = emptyList(), val currentId: String? = null)

    private val state = MutableStateFlow(load())
    val accounts: StateFlow<List<Account>> get() = _accounts.asStateFlow()
    private val _accounts = MutableStateFlow(state.value.accounts)

    val current: Account? get() = state.value.let { s -> s.accounts.firstOrNull { it.id == s.currentId } ?: s.accounts.firstOrNull() }

    fun setCurrent(account: Account) = save(state.value.copy(currentId = account.id))

    /** Reads again: the other Keepbox app may have signed in or out meanwhile. */
    fun reload() {
        val next = load()
        if (next != state.value) {
            state.value = next
            _accounts.value = next.accounts
        }
    }

    /** An API client for an account (null when its token can't be read). */
    fun client(account: Account): KeepboxClient? = tokens.get(account.id)?.let { KeepboxClient(account.apiBaseUrl, it, http) }

    /** Finishes signing in: checks the token, learns who it is, stores it. */
    suspend fun add(discovery: Discovery, token: String): Account {
        val me = KeepboxClient(discovery.apiBaseUrl, token, http).me()
        val account = Account.from(discovery, me)
        // Signing in again as the same person replaces the old token (and ends that session),
        // unless it is the very same token.
        state.value.accounts.firstOrNull { it.id == account.id }?.let { old ->
            val oldToken = tokens.get(old.id)
            if (oldToken != null && oldToken != token) {
                runCatching { KeepboxClient(old.apiBaseUrl, oldToken, http).sendUnit("POST", "/auth/logout") }
            }
        }
        tokens.set(account.id, token)
        save(State(state.value.accounts.filter { it.id != account.id } + account, account.id))
        return account
    }

    /** Signs out on the server (best effort) and forgets the account here. */
    suspend fun remove(account: Account) {
        client(account)?.let { runCatching { it.sendUnit("POST", "/auth/logout") } }
        forget(account)
    }

    /** The server said the token is no longer valid. */
    fun forget(account: Account) {
        tokens.remove(account.id)
        val rest = state.value.accounts.filter { it.id != account.id }
        save(State(rest, if (state.value.currentId == account.id) rest.firstOrNull()?.id else state.value.currentId))
    }

    private fun load(): State = runCatching { KeepboxJson.decodeFromString(State.serializer(), file.read()!!) }.getOrDefault(State())

    private fun save(next: State) {
        state.value = next
        _accounts.value = next.accounts
        file.write(KeepboxJson.encodeToString(State.serializer(), next))
    }
}
