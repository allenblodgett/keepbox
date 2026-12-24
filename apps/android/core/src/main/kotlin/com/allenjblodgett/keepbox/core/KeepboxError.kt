package com.allenjblodgett.keepbox.core

/** Why a Keepbox call failed, in words a person can read (the server's own, when it gave some). */
sealed class KeepboxError(message: String, cause: Throwable? = null) : Exception(message, cause) {
    class InvalidServerAddress : KeepboxError("That doesn’t look like a server address.")
    class NotAKeepboxServer : KeepboxError("No Keepbox server answered at that address.")
    class UnsupportedServer(version: String) : KeepboxError("This server ($version) is too old or too new for this app.")
    class ServerChanged : KeepboxError("This address now points to a different Keepbox installation. Sign in again.")
    class Unauthorized : KeepboxError("You’ve been signed out. Sign in again.")
    class Http(val status: Int, title: String) : KeepboxError(title)
    class Offline(cause: Throwable? = null) : KeepboxError("You’re offline.", cause)
    class Network(detail: String, cause: Throwable? = null) : KeepboxError(detail, cause)
    class Decoding(detail: String) : KeepboxError("The server sent something unexpected ($detail).")
    class SignInDenied : KeepboxError("Signing in wasn’t allowed.")
    class SignInExpired : KeepboxError("Signing in took too long. Try again.")

    fun isHttp(status: Int) = this is Http && this.status == status
}
