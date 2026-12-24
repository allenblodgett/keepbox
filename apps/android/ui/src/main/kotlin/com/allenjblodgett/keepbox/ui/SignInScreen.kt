package com.allenjblodgett.keepbox.ui

import android.net.Uri
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.OpenInBrowser
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.allenjblodgett.keepbox.core.AccountStore
import com.allenjblodgett.keepbox.core.ClientLogin
import com.allenjblodgett.keepbox.core.Discovery
import com.allenjblodgett.keepbox.core.ServerDiscovery
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Adding a server: its address, then signing in on the server's own page in a
 * Custom Tab (ADR-0033). The app never sees a password; two-step and single
 * sign-on just work. The app polls while the page is open.
 */
/** Who's signing in: each app's name, words, icon and return link. */
data class AppIdentity(
    val name: String,
    val tagline: String,
    /** The app's own URL scheme: the sign-in page sends the browser back here. */
    val scheme: String,
    val icon: androidx.compose.ui.graphics.vector.ImageVector,
) {
    val clientName: String get() = "$name on ${android.os.Build.MODEL}"
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

@Composable
fun SignInScreen(app: AppIdentity, accounts: AccountStore, onDone: () -> Unit, onCancel: (() -> Unit)? = null) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var address by remember { mutableStateOf("") }
    var discovery by remember { mutableStateOf<Discovery?>(null) }
    var code by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var waiting by remember { mutableStateOf<Job?>(null) }
    var confirmUnencrypted by remember { mutableStateOf(false) }

    fun findServer() {
        busy = true
        error = null
        scope.launch {
            try {
                discovery = ServerDiscovery.discover(address)
            } catch (e: Exception) {
                error = e.message
            } finally {
                busy = false
            }
        }
    }

    fun signIn() {
        val found = discovery ?: return
        busy = true
        error = null
        waiting?.cancel()
        waiting = scope.launch {
            try {
                val login = ClientLogin(found)
                val started = login.start(app.clientName, "${app.scheme}:/signed-in")
                code = started.code
                CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(context, Uri.parse(started.loginUrl))
                // Approved, refused, or abandoned: the server knows which.
                val token = login.waitForAnswer(started)
                accounts.add(found, token)
                // The browser tab is still on top: bring the app back over it (closes the tab).
                context.findActivity()?.let { activity ->
                    activity.startActivity(
                        Intent(activity, activity.javaClass)
                            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                    )
                }
                onDone()
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message
            } finally {
                busy = false
            }
        }
    }

    Column(
        Modifier.fillMaxSize().imePadding().padding(32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(app.icon, null, Modifier.size(72.dp), tint = MaterialTheme.colorScheme.primary)
        Spacer(Modifier.height(16.dp))
        Text(app.name, style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(6.dp))
        Text(
            discovery?.let { "Sign in with your account on ${Uri.parse(it.publicUrl).host}." } ?: app.tagline,
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(28.dp))
        if (discovery == null) {
            OutlinedTextField(
                value = address,
                onValueChange = { address = it },
                label = { Text("Server address") },
                placeholder = { Text("cloud.example.com") },
                supportingText = { Text("The address you use for Keepbox in a browser.") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false),
                keyboardActions = KeyboardActions(onGo = { if (address.isNotBlank()) findServer() }),
                modifier = Modifier.fillMaxWidth().testTag("serverAddress"),
            )
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = ::findServer,
                enabled = address.isNotBlank() && !busy,
                modifier = Modifier.fillMaxWidth().height(52.dp).testTag("findServer"),
            ) { if (busy) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) else Text("Continue") }
        } else {
            val unencrypted = discovery?.let(ServerDiscovery::isUnencrypted) == true
            if (unencrypted) {
                Text(
                    "This connection isn’t encrypted. Anyone on this network could see your files and take over your session. " +
                        "Only continue on a network you trust, such as your home network.",
                    color = MaterialTheme.colorScheme.error,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.testTag("unencryptedWarning"),
                )
                Spacer(Modifier.height(16.dp))
            }
            Button(
                onClick = { if (unencrypted) confirmUnencrypted = true else signIn() },
                enabled = !busy,
                modifier = Modifier.fillMaxWidth().height(52.dp).testTag("signIn"),
                contentPadding = ButtonDefaults.ButtonWithIconContentPadding,
            ) {
                Icon(if (unencrypted) Icons.Filled.LockOpen else Icons.Filled.OpenInBrowser, null)
                Spacer(Modifier.size(8.dp))
                Text(if (busy) "Waiting for the browser…" else if (unencrypted) "Sign in without encryption" else "Sign in with browser")
            }
            if (confirmUnencrypted) {
                AlertDialog(
                    onDismissRequest = { confirmUnencrypted = false },
                    icon = { Icon(Icons.Filled.LockOpen, null) },
                    title = { Text("Sign in without encryption?") },
                    text = {
                        Text("${discovery?.apiBaseUrl?.let { Uri.parse(it).host } ?: "This server"} uses plain http. " +
                            "Your session and your files would cross the network unencrypted.")
                    },
                    confirmButton = {
                        TextButton(onClick = { confirmUnencrypted = false; signIn() }, modifier = Modifier.testTag("signInUnencrypted")) {
                            Text("Sign in anyway")
                        }
                    },
                    dismissButton = { TextButton(onClick = { confirmUnencrypted = false }) { Text("Cancel") } },
                )
            }
            code?.let {
                Spacer(Modifier.height(12.dp))
                Text("If asked, check that the page shows the code $it.", color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
            }
            TextButton(onClick = {
                waiting?.cancel()
                discovery = null
                code = null
                error = null
                busy = false
            }) { Text("Use another server") }
        }
        error?.let {
            Spacer(Modifier.height(16.dp))
            ErrorLine(it)
        }
        onCancel?.let {
            Spacer(Modifier.height(8.dp))
            TextButton(onClick = { waiting?.cancel(); it() }) { Text("Cancel") }
        }
    }
}

@Composable
private fun ErrorLine(message: String) {
    androidx.compose.foundation.layout.Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Filled.ErrorOutline, null, tint = MaterialTheme.colorScheme.error)
        Spacer(Modifier.size(8.dp))
        Text(message, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("signInError"))
    }
}
