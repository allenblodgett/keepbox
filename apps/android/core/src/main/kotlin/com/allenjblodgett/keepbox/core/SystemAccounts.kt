package com.allenjblodgett.keepbox.core

import android.accounts.AbstractAccountAuthenticator
import android.accounts.AccountAuthenticatorResponse
import android.accounts.AccountManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.IBinder
import kotlinx.serialization.Serializable
import java.util.concurrent.ConcurrentHashMap

/**
 * Accounts and their tokens in Android's own account store (AccountManager), shared
 * by Keepbox Files and Keepbox Photos (both signed with the same key): signing in
 * once covers both apps, as on the iPhone (ADR-0044). They also show under
 * Settings › Accounts. Which account is in use is each app's own choice.
 */
class SystemAccounts(context: Context) : AccountFile, TokenStore {
    companion object {
        const val TYPE = "com.allenjblodgett.keepbox"
        private const val TOKEN = "session"
        private const val KEY_ID = "keepbox.id"
        private const val KEY_JSON = "keepbox.account"
    }

    @Serializable
    private data class State(val accounts: List<Account> = emptyList(), val currentId: String? = null)

    private val manager = AccountManager.get(context)
    private val prefs = context.getSharedPreferences("keepbox.current", Context.MODE_PRIVATE)
    /** A token set just before its account is saved (signing in sets the token first). */
    private val pending = ConcurrentHashMap<String, String>()

    private fun all() = manager.getAccountsByType(TYPE)
    private fun system(id: String) = all().firstOrNull { manager.getUserData(it, KEY_ID) == id }

    override fun read(): String {
        val accounts = all().mapNotNull { a ->
            manager.getUserData(a, KEY_JSON)?.let { runCatching { KeepboxJson.decodeFromString(Account.serializer(), it) }.getOrNull() }
        }.sortedBy { it.addedAt }
        return KeepboxJson.encodeToString(State.serializer(), State(accounts, prefs.getString("current", null)))
    }

    override fun write(text: String) {
        val state = KeepboxJson.decodeFromString(State.serializer(), text)
        prefs.edit().putString("current", state.currentId).apply()
        val wanted = state.accounts.associateBy { it.id }
        // Gone here: gone in both apps (signing out of either signs out of both, as on the iPhone).
        for (a in all()) if (manager.getUserData(a, KEY_ID) !in wanted) manager.removeAccountExplicitly(a)
        for (account in state.accounts) {
            val json = KeepboxJson.encodeToString(Account.serializer(), account)
            val existing = system(account.id)
            val system = existing ?: android.accounts.Account("${account.email} (${account.host})", TYPE).also {
                manager.addAccountExplicitly(it, null, Bundle().apply { putString(KEY_ID, account.id); putString(KEY_JSON, json) })
            }
            if (existing != null) manager.setUserData(system, KEY_JSON, json)
            pending.remove(account.id)?.let { manager.setAuthToken(system, TOKEN, it) }
        }
    }

    override fun get(accountId: String): String? =
        pending[accountId] ?: system(accountId)?.let { manager.peekAuthToken(it, TOKEN) }

    override fun set(accountId: String, token: String) {
        val system = system(accountId)
        if (system != null) manager.setAuthToken(system, TOKEN, token) else pending[accountId] = token
    }

    override fun remove(accountId: String) {
        pending.remove(accountId)
        system(accountId)?.let { a -> manager.peekAuthToken(a, TOKEN)?.let { manager.invalidateAuthToken(TYPE, it) } }
    }

    /**
     * Accounts saved by an earlier Keepbox Files (its own encrypted store) move here
     * once, so nobody has to sign in again.
     */
    fun adopt(oldFile: AccountFile, oldTokens: TokenStore) {
        if (all().isNotEmpty()) return
        val old = runCatching { KeepboxJson.decodeFromString(State.serializer(), oldFile.read() ?: return) }.getOrNull() ?: return
        val moved = old.accounts.filter { a -> oldTokens.get(a.id)?.let { pending[a.id] = it } != null }
        if (moved.isEmpty()) return
        write(KeepboxJson.encodeToString(State.serializer(), State(moved, old.currentId)))
        for (a in moved) oldTokens.remove(a.id)
        oldFile.write(KeepboxJson.encodeToString(State.serializer(), State()))
    }
}

/**
 * The account type's authenticator, which Android requires. Accounts are only
 * added from inside the apps (signing in through the browser), so "Add account"
 * in Settings opens the app.
 */
class KeepboxAuthenticator(private val context: Context) : AbstractAccountAuthenticator(context) {
    override fun addAccount(
        response: AccountAuthenticatorResponse?, accountType: String?, authTokenType: String?,
        requiredFeatures: Array<out String>?, options: Bundle?,
    ): Bundle {
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
        return Bundle().apply { putParcelable(AccountManager.KEY_INTENT, launch) }
    }

    override fun editProperties(response: AccountAuthenticatorResponse?, accountType: String?) = null
    override fun confirmCredentials(response: AccountAuthenticatorResponse?, account: android.accounts.Account?, options: Bundle?) = null
    override fun getAuthToken(response: AccountAuthenticatorResponse?, account: android.accounts.Account?, authTokenType: String?, options: Bundle?) = null
    override fun getAuthTokenLabel(authTokenType: String?) = "Keepbox session"
    override fun updateCredentials(response: AccountAuthenticatorResponse?, account: android.accounts.Account?, authTokenType: String?, options: Bundle?) = null
    override fun hasFeatures(response: AccountAuthenticatorResponse?, account: android.accounts.Account?, features: Array<out String>?) =
        Bundle().apply { putBoolean(AccountManager.KEY_BOOLEAN_RESULT, false) }
}

class KeepboxAuthenticatorService : Service() {
    private val authenticator by lazy { KeepboxAuthenticator(this) }
    override fun onBind(intent: Intent?): IBinder? = authenticator.iBinder
}
