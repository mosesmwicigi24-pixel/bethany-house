import axios, {
    type AxiosInstance,
    type AxiosRequestConfig,
    type AxiosResponse,
    type InternalAxiosRequestConfig,
} from "axios";
import type { ApiError } from "@/types";
import {
    waitForPinUnlock,
    waitForStepUp,
    type StepUpMethod,
} from "@/store/security.store";

// ─── Token storage ────────────────────────────────────────────────────────────
// Uses localStorage so the token persists across PWA restarts, tab closes,
// and device sleep — essential for a mobile-first PWA experience.
// XSS risk is acceptable here: the app is an internal admin tool served
// over HTTPS with no user-generated HTML rendering.

import "@/lib/native"; // window.BethanyNative typing
const TOKEN_KEY = "bh_admin_token";
// Keep a tab's account separate from the shared browser token. sessionStorage
// survives a reload of this tab, so reloading after another tab signs in
// cannot silently adopt that other person's account. The value is already a
// same-origin localStorage secret; it is never put in a URL, log or cache key.
const TAB_TOKEN_KEY = "bh_admin_tab_token";
const STALE_TAB_MARKER = "!bethany-session-invalidated!";
const sharedToken = (): string | null => localStorage.getItem(TOKEN_KEY);
function notifySessionChanging(): void {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("auth:session-changing"));
}
let tabInvalidated = false;
let tabToken: string | null = (() => {
    const current = sharedToken();
    try {
        const saved = sessionStorage.getItem(TAB_TOKEN_KEY);
        if (saved === STALE_TAB_MARKER) { tabInvalidated = true; return null; }
        if (saved !== null) {
            if (saved === current) return saved;
            // The storage event can be missed while this tab is suspended.
            // Retire its old bearer and keep the reload fail-closed.
            sessionStorage.setItem(TAB_TOKEN_KEY, STALE_TAB_MARKER);
            tabInvalidated = true;
            return null;
        }
        if (current !== null) sessionStorage.setItem(TAB_TOKEN_KEY, current);
    } catch {
        // A restored shared token cannot be attributed to this tab without
        // its marker. Require explicit sign-in rather than adopt another tab.
        tabInvalidated = true;
        return null;
    }
    return current;
})();

function rememberTabToken(token: string | null): void {
    tabToken = token;
    tabInvalidated = false;
    try {
        if (token === null) sessionStorage.removeItem(TAB_TOKEN_KEY);
        else sessionStorage.setItem(TAB_TOKEN_KEY, token);
    } catch {
        // The in-memory binding still protects this page while it is open.
    }
}

export const tokenStorage = {
    get: (): string | null => !tabInvalidated && sharedToken() === tabToken ? tabToken : null,
    ownsSharedSession: (): boolean => !tabInvalidated && sharedToken() === tabToken,
    isSharedTokenKey: (key: string | null): boolean => key === TOKEN_KEY || key === null,
    invalidateLocalSession: () => {
        tabToken = null;
        tabInvalidated = true;
        // Do not retain the previous bearer after another tab takes over.
        // The non-secret marker prevents a reload from silently adopting it.
        try { sessionStorage.setItem(TAB_TOKEN_KEY, STALE_TAB_MARKER); } catch { /* stays invalid in memory */ }
    },
    set: (token: string) => {
        if (token !== tabToken) notifySessionChanging();
        localStorage.setItem(TOKEN_KEY, token);
        rememberTabToken(token);
    },
    remove: () => {
        // A stale tab must never remove the replacement account's token.
        if (tabInvalidated || sharedToken() !== tabToken) return;
        if (tabToken !== null) notifySessionChanging();
        localStorage.removeItem(TOKEN_KEY);
        rememberTabToken(null);
    },
};

// ─── Device key (named sign-in devices) ───────────────────────────────────────
// A website cannot read a device's own name, so the console keeps a random key
// in this browser and sends it with every request; the hub stores only its
// hash and lets the person (or an administrator) name the device. It survives
// signing out on purpose — it identifies the machine, not the session.
// The touch-point count tells an iPad (whose Safari poses as a Mac) from a Mac.

const DEVICE_KEY = "bh_device_id";
let deviceKeyCache: string | null | undefined;

function randomKey(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function deviceKey(): string | null {
    if (deviceKeyCache !== undefined) return deviceKeyCache;
    // The store app keeps one id per install in secure storage (People PR 8):
    // survives a WebView cache clear, so the named device stays the same.
    const native = typeof window !== "undefined" ? window.BethanyNative?.deviceId : undefined;
    if (native && /^[A-Za-z0-9-]{16,64}$/.test(native)) { deviceKeyCache = native; return native; }
    try {
        let key = localStorage.getItem(DEVICE_KEY);
        if (!key || !/^[A-Za-z0-9-]{16,64}$/.test(key)) {
            key = randomKey();
            localStorage.setItem(DEVICE_KEY, key);
        }
        deviceKeyCache = key;
    } catch {
        // Storage blocked (private mode): no stable key, so no named device.
        deviceKeyCache = null;
    }
    return deviceKeyCache;
}

const touchPoints = typeof navigator !== "undefined" ? String(Math.min(20, navigator.maxTouchPoints || (typeof window !== "undefined" && window.BethanyNative ? 5 : 0))) : "0";

// ─── Activity (idle limits) ───────────────────────────────────────────────────
// The server ends (or, for a clerk, PIN-locks) a session that has been idle
// past its role's limit (Phase 4C). Screens poll in the background, which must
// not count as the person being there: a request sent when nobody has touched
// the screen for a while is marked as background and does not reset the clock.

const BACKGROUND_AFTER_MS = 30_000;
let lastInteraction = Date.now();

if (typeof window !== "undefined") {
    const touch = () => { lastInteraction = Date.now(); };
    for (const ev of ["pointerdown", "keydown", "touchstart", "wheel"]) {
        window.addEventListener(ev, touch, { passive: true, capture: true });
    }
}

type RetryableConfig = InternalAxiosRequestConfig & { _securityRetries?: number; expectedSessionToken?: string; dispatchedSessionToken?: string | null; skipSecurityPrompts?: boolean; anonymousSession?: boolean; independentPublicRequest?: boolean; anonymousSharedToken?: string | null };

/** Bind sensitive asynchronous work to the session that initiated it. */
export function sessionBound(token: string, options?: { nonInteractive?: boolean }): AxiosRequestConfig & { expectedSessionToken: string; skipSecurityPrompts?: boolean } {
    return { expectedSessionToken: token, ...(options?.nonInteractive ? { skipSecurityPrompts: true } : {}) };
}

/** A sign-in/recovery request must not inherit a different tab's bearer. */
export function anonymousSession(): AxiosRequestConfig & { anonymousSession: true } {
    return { anonymousSession: true };
}

/** Public endpoints do not depend on an administrator's account or bearer. */
export function publicRequest(): AxiosRequestConfig & { anonymousSession: true; independentPublicRequest: true } {
    return { anonymousSession: true, independentPublicRequest: true };
}

function sessionChanged(): ApiError {
    return { message: "Your session changed. Please try again.", errors: {}, reason: "session_changed" };
}

function sessionIsCurrent(config?: RetryableConfig): boolean {
    if (config?.anonymousSession)
        return config.independentPublicRequest || config.anonymousSharedToken === undefined || sharedToken() === config.anonymousSharedToken;
    if (!tokenStorage.ownsSharedSession()) return false;
    if (config?.expectedSessionToken !== undefined)
        return !!config.expectedSessionToken && tokenStorage.get() === config.expectedSessionToken;
    return config?.dispatchedSessionToken === undefined || tokenStorage.get() === config.dispatchedSessionToken;
}

// ─── Client factory ───────────────────────────────────────────────────────────

function createApiClient(): AxiosInstance {
    const client = axios.create({
        baseURL: import.meta.env.VITE_API_URL ?? "/api",
        timeout: 30_000,
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Requested-With": "XMLHttpRequest",
        },
    });

    // ── Request: inject Bearer token ──────────────────────────────────────────
    client.interceptors.request.use(
        (config: RetryableConfig) => {
            if (config.anonymousSession) {
                if (!sessionIsCurrent(config)) throw sessionChanged();
                config.anonymousSharedToken = sharedToken();
                delete config.headers.Authorization;
            } else {
                const token = tokenStorage.get();
                if (!sessionIsCurrent(config)) throw sessionChanged();
                config.dispatchedSessionToken = token;
                if (token) {
                    config.headers.Authorization = `Bearer ${config.expectedSessionToken ?? token}`;
                }
            }
            const key = deviceKey();
            if (key) {
                config.headers["X-Device-Id"] = key;
                config.headers["X-Device-Touch"] = touchPoints;
            }
            if (Date.now() - lastInteraction > BACKGROUND_AFTER_MS) {
                config.headers["X-Background-Request"] = "1";
            }
            // When the body is FormData, let the browser/Axios set Content-Type
            // automatically (it must include the multipart boundary). Removing the
            // hardcoded 'application/json' header here prevents it from overriding
            // the correct 'multipart/form-data; boundary=...' that Axios generates.
            if (config.data instanceof FormData) {
                delete config.headers["Content-Type"];
            }
            return config;
        },
        (error) => Promise.reject(error),
    );

    // ── Response: normalise errors, handle 401 ────────────────────────────────
    client.interceptors.response.use(
        (response: AxiosResponse) => sessionIsCurrent(response.config as RetryableConfig)
            ? response : Promise.reject(sessionChanged()),
        (error) => {
            if (error?.reason === "session_changed") return Promise.reject(error);
            const config = error.config as RetryableConfig | undefined;
            if (!sessionIsCurrent(config)) return Promise.reject(sessionChanged());
            if (!error.response) {
                // Network / timeout error
                return Promise.reject({
                    message: "Network error. Please check your connection.",
                    errors: {},
                } satisfies ApiError);
            }

            const { status, data } = error.response;
            const retries = config?._securityRetries ?? 0;

            // A clerk's idle session is held behind the terminal PIN. Wait for
            // the PIN (PinLockOverlay), then send the same request again. The
            // register and the sale on screen are untouched.
            if (status === 423 && config && !config.skipSecurityPrompts && retries < 3) {
                return readJson(data).then(async (body) => {
                    if (!sessionIsCurrent(config)) return Promise.reject(sessionChanged());
                    if (body?.reason !== "pin_locked") {
                        return Promise.reject({
                            status,
                            message: body?.message ?? "This account is locked.",
                            errors: body?.errors ?? {},
                            reason: body?.reason,
                        } satisfies ApiError);
                    }
                    await waitForPinUnlock(config.expectedSessionToken ?? config.dispatchedSessionToken ?? undefined);
                    if (!sessionIsCurrent(config)) return Promise.reject(sessionChanged());
                    config._securityRetries = retries + 1;
                    return client.request(config);
                });
            }

            if (status === 401) {
                if (config?.anonymousSession) return Promise.reject({
                    status, message: data?.message ?? (config.independentPublicRequest ? "Request failed." : "Sign-in failed."), errors: data?.errors ?? {},
                } satisfies ApiError);
                // A late response from any old request must not sign out the
                // account that replaced it while the request was in flight.
                if (config && config.dispatchedSessionToken !== tokenStorage.get()) return Promise.reject(sessionChanged());
                tokenStorage.remove();
                // Redirect to login without hard reload to preserve SPA history
                window.dispatchEvent(new CustomEvent("auth:expired"));
                return Promise.reject({
                    status,
                    message: "Your session has expired. Please log in again.",
                    errors: {},
                } satisfies ApiError);
            }

            if (status === 403) {
                // The download gate holds files for approval with a 403 whose
                // body says so. File downloads ask for a Blob, so the body may
                // need reading first. Announce it (DownloadApprovalDialog opens)
                // instead of flattening it into "no permission".
                return readJson(data).then(async (body) => {
                    if (!sessionIsCurrent(config)) return Promise.reject(sessionChanged());
                    // A privileged action needs the person to confirm it is
                    // them (Phase 4C step-up). Ask (StepUpDialog), then send
                    // the same request again; cancelling fails it quietly.
                    if (body?.code === "step_up_required" && config && !config.skipSecurityPrompts && retries < 2) {
                        const confirmed = await waitForStepUp(
                            (body.method ?? "password") as StepUpMethod,
                            (body.fallback ?? (body.method === "totp" ? "totp" : "password")) as Exclude<StepUpMethod, "passkey">,
                            config.expectedSessionToken ?? config.dispatchedSessionToken ?? undefined,
                        );
                        if (!sessionIsCurrent(config)) return Promise.reject(sessionChanged());
                        if (confirmed) {
                            config._securityRetries = retries + 1;
                            return client.request(config);
                        }
                        return Promise.reject({
                            status,
                            message: "Cancelled — the action needs you to confirm it’s you.",
                            errors: {},
                            reason: "step_up_cancelled",
                        } satisfies ApiError);
                    }
                    if (body?.code === "download_approval_required") {
                        window.dispatchEvent(new CustomEvent("download:held", { detail: body }));
                        return Promise.reject({
                    status,
                            message: "This download needs approval. Add a reason to send the request.",
                            errors: {},
                            reason: "download_approval_required",
                        } satisfies ApiError);
                    }
                    if (body?.code === "download_token_invalid") {
                        return Promise.reject({
                    status,
                            message: body.message ?? "This download link cannot be used.",
                            errors: {},
                            reason: "download_token_invalid",
                        } satisfies ApiError);
                    }
                    return Promise.reject({
                    status,
                        message: body?.message && body.message !== "This action is unauthorized."
                            ? body.message
                            : "You do not have permission to perform this action.",
                        errors: {},
                    } satisfies ApiError);
                });
            }

            if (status === 422 && data.errors) {
                return Promise.reject({
                    status,
                    message: data.message ?? "Validation failed.",
                    errors: data.errors,
                    reason: data.reason,
                } satisfies ApiError);
            }

            if (status === 429) {
                // A refusal that explains itself (it carries a code, e.g. a
                // locked approver PIN on the till) keeps its own message.
                return Promise.reject({
                    status,
                    message: data?.code && data?.message
                        ? data.message
                        : "Too many requests. Please wait a moment and try again.",
                    errors: {},
                    reason: data?.code,
                } satisfies ApiError);
            }

            // Carry the API's `reason` code through. Several endpoints refuse
            // with {message, reason} and no `errors` bag; without this the
            // caller only ever saw the prose and had to guess what happened.
            return Promise.reject({
                    status,
                message: data?.message ?? "An unexpected error occurred.",
                errors: data?.errors ?? {},
                reason: data?.reason ?? data?.code,
                detail: data && typeof data === "object" ? data : undefined,
            } satisfies ApiError);
        },
    );

    return client;
}

/** A response body as JSON, whether axios gave an object, a string or a Blob. */
async function readJson(data: unknown): Promise<any> {
    try {
        if (data instanceof Blob) return JSON.parse(await data.text());
        if (typeof data === "string") return JSON.parse(data);
        return data ?? null;
    } catch {
        return null;
    }
}

export const api = createApiClient();

// ─── Typed request helpers ────────────────────────────────────────────────────

export async function get<T>(
    url: string,
    config?: AxiosRequestConfig,
): Promise<T> {
    const { data } = await api.get<T>(url, config);
    return data;
}

export async function post<T>(
    url: string,
    body?: unknown,
    config?: AxiosRequestConfig,
): Promise<T> {
    const { data } = await api.post<T>(url, body, config);
    return data;
}

export async function put<T>(
    url: string,
    body?: unknown,
    config?: AxiosRequestConfig,
): Promise<T> {
    const { data } = await api.put<T>(url, body, config);
    return data;
}

export async function patch<T>(
    url: string,
    body?: unknown,
    config?: AxiosRequestConfig,
): Promise<T> {
    const { data } = await api.patch<T>(url, body, config);
    return data;
}

export async function del<T>(
    url: string,
    config?: AxiosRequestConfig,
): Promise<T> {
    const { data } = await api.delete<T>(url, config);
    return data;
}
