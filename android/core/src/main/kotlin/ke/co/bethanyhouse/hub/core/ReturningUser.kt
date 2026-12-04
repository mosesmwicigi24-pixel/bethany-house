package ke.co.bethanyhouse.hub.core

/**
 * Who last signed in on this device (owner, 2026-11-30; the console's
 * lib/returningUser.ts). When a session ends on its own (the idle or shift
 * limit) the sign-in screen greets that person by first name and asks only
 * for the password, not the email again.
 *
 * A first name and an email, nothing else: no password, no token, nothing the
 * server trusts. The sign-in that follows is the full one (password, then the
 * two-step code where the account has it; the lockout counts as before).
 * Signing out by hand forgets it, so a shared tablet handed to the next
 * person opens on the ordinary sign-in.
 */
data class ReturningUser(val name: String, val email: String) {
    fun encode(): String = "$name\n$email"

    companion object {
        fun of(me: Me): ReturningUser? {
            val email = me.email.trim()
            if (!email.contains("@")) return null
            val first = (me.raw["first_name"].str ?: "").trim().ifBlank { me.name.trim().substringBefore(" ") }
            return ReturningUser(first.replace("\n", " "), email)
        }

        fun decode(stored: String?): ReturningUser? {
            val parts = stored?.split("\n", limit = 2) ?: return null
            if (parts.size != 2 || !parts[1].contains("@")) return null
            return ReturningUser(parts[0], parts[1])
        }
    }
}
