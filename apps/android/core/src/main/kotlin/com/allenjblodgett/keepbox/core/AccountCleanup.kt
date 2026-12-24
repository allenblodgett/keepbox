package com.allenjblodgett.keepbox.core

import android.content.SharedPreferences
import java.io.File

/**
 * Removing what an account left on this phone once it's signed out, however that
 * happened: signing out in this app, the server ending the session, or signing out
 * in the other Keepbox app (they share one sign-in). Each app runs it whenever its
 * account list changes, which also covers starting up after the other app signed out.
 */
object AccountCleanup {
    /** The folder (or file stem) name used for an account's own data. */
    fun dirName(account: Account): String = account.id.replace('|', '_')

    /**
     * Deletes what's directly in [root] named `<account dir name><suffix>` for an
     * account not in [keep]. Anything named otherwise is left alone, so only
     * per-account folders should be swept this way.
     */
    fun sweep(root: File, keep: Collection<Account>, suffix: String = "") {
        val wanted = keep.map { dirName(it) + suffix }.toSet()
        root.listFiles()?.forEach { item ->
            if (item.name !in wanted && looksLikeAccount(item.name.removeSuffix(suffix)) && item.name.endsWith(suffix)) {
                item.deleteRecursively()
            }
        }
    }

    /** "<instance uuid>_<user uuid>". */
    private fun looksLikeAccount(name: String): Boolean =
        Regex("[0-9a-fA-F-]{36}_[0-9a-fA-F-]{36}").matches(name)

    /**
     * Whether an account seen before is gone now (shared caches that aren't kept per
     * account are then cleared); remembers the current ones.
     */
    fun accountsWentAway(prefs: SharedPreferences, accounts: Collection<Account>): Boolean {
        val now = accounts.map { it.id }.toSet()
        val before = prefs.getStringSet("known", null)?.toSet()
        prefs.edit().putStringSet("known", now).apply()
        return before != null && (before - now).isNotEmpty()
    }

    /**
     * Keeps a cache of per-item folders small: those not used for [maxAgeMillis] go,
     * then the least recently used until the rest fits in [limit]. [keep] stays.
     */
    fun trim(root: File, limit: Long, maxAgeMillis: Long, keep: File? = null) {
        val oldest = System.currentTimeMillis() - maxAgeMillis
        val kept = keep?.canonicalPath
        root.listFiles()?.forEach { dir ->
            if (kept != null && kept.startsWith(dir.canonicalPath + File.separator)) return@forEach
            val newest = dir.walkBottomUp().filter { it.isFile }.maxOfOrNull { it.lastModified() } ?: dir.lastModified()
            if (newest < oldest) dir.deleteRecursively()
        }
        pruneLeastRecentlyUsed(root, limit, keep)
    }
}
