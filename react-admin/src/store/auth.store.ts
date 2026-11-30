import { create } from "zustand";
import { rememberReturningUser, forgetReturningUser } from "@/lib/returningUser";
import { authApi } from "@/api/auth";
import { tokenStorage } from "@/api/client";
import { registerPush, unregisterPush } from "@/lib/pushRegistration";
import { resetSecurityPrompts } from "@/store/security.store";
import { useToastStore } from "@/store/toast.store";
import { queueSignOutBehindUpdates } from "@/lib/offlineQueue";
import type { User, LoginCredentials, LoginResponse, ApiError } from "@/types";

/**
 * Why the signed-in user could not be loaded at start-up, when the session
 * itself was never refused: no connection, or the server failed or was busy.
 * The token is kept — only the server can end a session (401/403).
 */
export type StartupError = "offline" | "server";

interface AuthStore {
    user: User | null;
    token: string | null;
    /** Opaque generation for per-session caches; never contains the token. */
    sessionScope: number;
    isAuthenticated: boolean;
    isLoading: boolean;
    startupError: StartupError | null;
    locationEventId: string | null;
    // Actions
    login: (
        credentials: LoginCredentials,
    ) => Promise<{ requires2fa: boolean; requires2faSetup?: boolean; userId?: number }>;
    logout: () => Promise<void>;
    verify2fa: (userId: number, code: string, useRecoveryCode?: boolean) => Promise<LoginResponse>;
    /** Staged 2FA rollout: a secret + QR for the person setting 2FA up at sign-in. */
    start2faSetup: (userId: number) => Promise<{ secret_key: string; qr_code_url: string }>;
    /** Confirms the first code. Returns the session WITHOUT applying it, so the
     *  recovery codes can be shown first; completeLogin() applies it. */
    confirm2faSetup: (userId: number, code: string) => Promise<LoginResponse>;
    completeLogin: (res: LoginResponse) => boolean;
    fetchMe: () => Promise<void>;
    setUser: (user: User) => void;
    clearLocationEvent: (eventId: string) => void;
    clearAuth: () => void;
}

// The password step's one-time proof, held only until the code is entered.
// Kept out of the store state so it never reaches persistence or devtools.
let pending2faChallenge: string | null = null;
// Same for the staged-rollout setup step's proof.
let pending2faSetup: string | null = null;
// Old sign-in/sign-out continuations must never replace a newer session.
let authOperation = 0;
let logoutBarrier: Promise<void> | null = null;
const stagedSessions = new WeakMap<object, number>();
const staleAuth = () => ({ message: "Your sign-in changed. Please try again.", errors: {}, reason: "session_changed" });

export const useAuthStore = create<AuthStore>((set, get) => ({
    user: null,
    token: tokenStorage.get(),
    sessionScope: 0,
    isAuthenticated: !!tokenStorage.get(),
    isLoading: false,
    startupError: null,
    locationEventId: null,

    login: async (credentials) => {
        const operation = ++authOperation;
        pending2faChallenge = null;
        pending2faSetup = null;
        set({ isLoading: true });
        try {
            if (logoutBarrier) await logoutBarrier;
            if (operation !== authOperation) throw staleAuth();
            const res = await authApi.login(credentials);
            if (operation !== authOperation) throw staleAuth();

            if (res.requires_2fa && res.user_id) {
                pending2faChallenge = res.challenge ?? null;
                set({ isLoading: false });
                return { requires2fa: true, userId: res.user_id };
            }

            if (res.requires_2fa_setup && res.user_id) {
                pending2faSetup = res.setup_token ?? null;
                set({ isLoading: false });
                return { requires2fa: false, requires2faSetup: true, userId: res.user_id };
            }

            stagedSessions.set(res, operation);
            if (!get().completeLogin(res)) throw staleAuth();

            return { requires2fa: false };
        } catch (err) {
            if (operation === authOperation) set({ isLoading: false });
            throw err;
        }
    },

    verify2fa: async (userId, code, useRecoveryCode = false) => {
        const operation = ++authOperation;
        set({ isLoading: true });
        try {
            if (logoutBarrier) await logoutBarrier;
            if (operation !== authOperation) throw staleAuth();
            const res = await authApi.verify2fa(userId, code, pending2faChallenge ?? '', useRecoveryCode);
            if (operation !== authOperation) throw staleAuth();
            pending2faChallenge = null;
            stagedSessions.set(res, operation);
            if (!get().completeLogin(res)) throw staleAuth();
            return res;
        } catch (err) {
            if (operation === authOperation) set({ isLoading: false });
            throw err;
        }
    },

    start2faSetup: async (userId) => {
        const operation = authOperation;
        const result = await authApi.setup2fa(userId, pending2faSetup ?? '');
        if (operation !== authOperation) throw staleAuth();
        return result;
    },

    confirm2faSetup: async (userId, code) => {
        const operation = ++authOperation;
        set({ isLoading: true });
        try {
            if (logoutBarrier) await logoutBarrier;
            if (operation !== authOperation) throw staleAuth();
            const res = await authApi.confirm2faSetup(userId, pending2faSetup ?? '', code);
            if (operation !== authOperation) throw staleAuth();
            pending2faSetup = null;
            stagedSessions.set(res, operation);
            set({ isLoading: false });
            return res;
        } catch (err) {
            if (operation === authOperation) set({ isLoading: false });
            throw err;
        }
    },

    completeLogin: (res) => {
        if (stagedSessions.get(res) !== authOperation) return false;
        stagedSessions.delete(res);
        ++authOperation;
        // A replacement account must not inherit the previous session's PIN
        // or step-up overlay and waiters. No new-session prompt exists yet.
        if (get().token && get().token !== res.token) resetSecurityPrompts();
        tokenStorage.set(res.token);
        set({
            user: res.user,
            token: res.token,
            sessionScope: get().sessionScope + 1,
            isAuthenticated: true,
            isLoading: false,
            locationEventId: res.location_capture?.event_id ?? null,
        });
        rememberReturningUser(res.user);

        // Phase 2 - register push after login
        registerPush(res.token);
        return true;
    },

    logout: async () => {
        const operation = ++authOperation;
        pending2faChallenge = null;
        pending2faSetup = null;
        const token = get().token;
        const scope = get().sessionScope;
        if (!token || tokenStorage.get() !== token) { get().clearAuth(); return; }
        const current = () => get().token === token && get().sessionScope === scope && tokenStorage.get() === token;
        const cleanup = (async () => {
        // Phase 2 - unregister push best-effort.
        // MUST be in its own try/catch — if it throws (no SW, push not
        // supported, network error) it must NOT block clearAuth().
        try {
            await unregisterPush(token);
        } catch {
            // Non-critical — always continue to clear auth
        }

        // A shared tablet: the next person must not open the last one's
        // session or task list from the offline cache (sw.ts).
        if (!current()) return;
        try {
            await Promise.all([caches.delete("api-my-tasks"), caches.delete("api-session")]);
        } catch {
            // No Cache Storage (private mode, old browser) — nothing cached.
        }

        // Updates still waiting to sync go first, under this person's name;
        // the sign-out follows them through the queue (offlineQueue.ts).
        if (!current()) return;
        let waiting = 0;
        try {
            waiting = await queueSignOutBehindUpdates(token);
        } catch {
            // No IndexedDB — nothing can be waiting.
        }

        if (!current()) return;
        let cleared = false;
        try {
            if (waiting === 0) await authApi.logout(token);
        } catch {
            // Swallow — clear locally regardless
        } finally {
            if (current()) {
                // A replacement login waits for this cleanup. Clear only A's
                // local session without invalidating that pending login attempt.
                tokenStorage.remove();
                resetSecurityPrompts();
                set({ user: null, token: null, sessionScope: get().sessionScope + 1,
                    isAuthenticated: false, isLoading: authOperation !== operation && get().isLoading,
                    startupError: null, locationEventId: null });
                forgetReturningUser();
                cleared = true;
            }
        }

        if (cleared && waiting > 0) {
            useToastStore.getState().info(
                waiting === 1
                    ? "Signed out. Your 1 waiting update will sync under your name when the tablet is online."
                    : `Signed out. Your ${waiting} waiting updates will sync under your name when the tablet is online.`,
            );
        }
        })();
        logoutBarrier = cleanup;
        try { await cleanup; } finally { if (logoutBarrier === cleanup) logoutBarrier = null; }
    },

    fetchMe: async () => {
        const token = tokenStorage.get();
        if (!token || get().token !== token) return;
        const scope = get().sessionScope;
        const isCurrent = () => tokenStorage.get() === token && get().token === token && get().sessionScope === scope;
        // RequireAuth and HomeRedirect can both ask on the same render.
        if (get().isLoading) return;

        // startupError stays until an attempt succeeds, so a retry shows
        // "trying again" on the problem screen rather than a blank spinner.
        set({ isLoading: true });
        try {
            const { user, location_capture } = await authApi.me(token);
            if (!isCurrent()) return;
            set({ user, isAuthenticated: true, isLoading: false, startupError: null,
                locationEventId: location_capture?.event_id ?? null });
            rememberReturningUser(user);

            // Phase 2 - re-register on page refresh in case the subscription
            // row was cleared from the DB (e.g. after db:fresh in dev)
            registerPush(token);
        } catch (err) {
            if (!isCurrent()) return;
            const status = (err as ApiError | undefined)?.status;
            // Only the server can end a session: 401 (token gone, expired or
            // idle-ended — SessionPolicy) or 403 (no longer active staff —
            // EnsureStaff). No connection, a 5xx or a 429 says nothing about
            // the session, so the token stays and the person can try again
            // instead of retyping their password on a shop-floor tablet.
            if (status === 401 || status === 403) {
                get().clearAuth();
                return;
            }
            const offline = status === undefined
                && typeof navigator !== "undefined" && navigator.onLine === false;
            set({ isLoading: false, startupError: offline ? "offline" : "server" });
        }
    },

    setUser: (user) => set({ user }),
    clearLocationEvent: (eventId) => set((state) => state.locationEventId === eventId ? { locationEventId: null } : {}),

    clearAuth: () => {
        ++authOperation;
        pending2faChallenge = null;
        pending2faSetup = null;
        const token = get().token;
        // Never erase a different account that signed in in another tab.
        if (token && tokenStorage.get() === token) tokenStorage.remove();
        // Nothing waits on a PIN or a step-up once signed out.
        resetSecurityPrompts();
        set({
            user: null,
            token: null,
            sessionScope: get().sessionScope + 1,
            isAuthenticated: false,
            isLoading: false,
            startupError: null,
            locationEventId: null,
        });
    },
}));

// localStorage is shared between tabs. A different tab can replace or remove
// its bearer without this tab receiving a synchronous notification. The API
// client rejects the mismatch immediately; this listener also removes stale UI
// and prompt state without touching the other tab's token or offline work.
if (typeof window !== "undefined") {
    window.addEventListener("storage", (event: StorageEvent) => {
        if (!tokenStorage.isSharedTokenKey(event.key) || tokenStorage.ownsSharedSession()) return;
        window.dispatchEvent(new CustomEvent("auth:session-changing"));
        tokenStorage.invalidateLocalSession();
        useAuthStore.getState().clearAuth();
        window.dispatchEvent(new CustomEvent("auth:external-session-changed"));
    });
}
