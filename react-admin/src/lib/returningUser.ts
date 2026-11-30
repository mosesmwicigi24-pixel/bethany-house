/**
 * Who last signed in on this device (owner, 2026-11-30): when a session ends
 * on its own — the idle or shift limit — the sign-in page greets that person
 * by name and asks only for the password, not the email again.
 *
 * Kept here: a name and an email, nothing else. No password, no token, and
 * nothing the server trusts — the sign-in that follows is the full one
 * (password, then the two-step code where the account has it; the lockout
 * counts as before). Pressing Sign out forgets it, so a shared tablet handed
 * to the next person opens on the ordinary sign-in.
 */
const KEY = "bh_returning_user";

export interface ReturningUser {
    name: string;
    email: string;
}

export function rememberReturningUser(user: { first_name?: string | null; name?: string | null; email?: string | null } | null | undefined): void {
    if (!user?.email) return;
    try {
        const name = (user.first_name || user.name || "").trim();
        localStorage.setItem(KEY, JSON.stringify({ name, email: user.email }));
    } catch {
        // Private mode or blocked storage: the ordinary sign-in is shown.
    }
}

export function readReturningUser(): ReturningUser | null {
    try {
        const raw = localStorage.getItem(KEY);
        if (!raw) return null;
        const v = JSON.parse(raw);
        return typeof v?.email === "string" && v.email.includes("@")
            ? { name: typeof v.name === "string" ? v.name : "", email: v.email }
            : null;
    } catch {
        return null;
    }
}

export function forgetReturningUser(): void {
    try {
        localStorage.removeItem(KEY);
    } catch {
        // Nothing to forget.
    }
}
