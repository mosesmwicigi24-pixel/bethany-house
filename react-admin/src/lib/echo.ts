/**
 * echo.ts - Phase 2: Laravel Echo + Reverb WebSocket client
 */

import Echo from "laravel-echo";
import Pusher from "pusher-js";
import { tokenStorage } from "@/api/client";

declare global {
    interface Window {
        Pusher: typeof Pusher;
        Echo: Echo<"reverb">;
    }
}

let echoInstance: Echo<"reverb"> | null = null;
let echoToken: string | null = null;

// Disconnect the previous account's socket when this tab adopts a new
// session, signs out, or sees another tab replace the shared bearer.
if (typeof window !== "undefined") window.addEventListener("auth:session-changing", disconnectEcho);

export function getEcho(): Echo<"reverb"> {
    const token = tokenStorage.get();
    if (!token) {
        disconnectEcho();
        throw new Error("Your session changed. Please sign in again.");
    }
    if (echoInstance && echoToken !== token) disconnectEcho();
    if (echoInstance) return echoInstance;

    window.Pusher = Pusher;

    // Fix 1: authEndpoint must be the full Laravel URL in dev because the
    // frontend (port 3002) and backend (port 8000) are on different ports.
    // A relative path would hit the Vite dev server, not Laravel.
    const laravelBase = import.meta.env.VITE_API_URL ?? "http://localhost:8000";

    // Fix 2: wsPort must match the HOST port Reverb is exposed on.
    // In docker-compose.dev.yml it's mapped as 127.0.0.1:9000->8080, so
    // VITE_REVERB_PORT should be 9000 in your .env.
    const wsPort = parseInt(import.meta.env.VITE_REVERB_PORT ?? "9000");

    echoInstance = new Echo({
        broadcaster:       "reverb",
        key:               import.meta.env.VITE_REVERB_APP_KEY,
        wsHost:            import.meta.env.VITE_REVERB_HOST ?? "localhost",
        wsPort,
        wssPort:           wsPort,
        forceTLS:          (import.meta.env.VITE_REVERB_SCHEME ?? "http") === "https",
        enabledTransports: ["ws", "wss"],

        // Fix 3: full URL so the auth request goes to Laravel, not Vite.
        // Also re-reads the token at connection time (not module load time).
        authEndpoint: `${laravelBase}/broadcasting/auth`,
        auth: {
            headers: {
                Authorization: `Bearer ${token}`,
                Accept:        "application/json",
            },
        },
    });

    echoToken = token;
    return echoInstance;
}

/**
 * Call this on logout or when the token changes so the next getEcho()
 * call creates a fresh connection with the new/cleared token.
 */
export function disconnectEcho(): void {
    echoInstance?.disconnect();
    echoInstance = null;
    echoToken = null;
}

/** Leave only the captured connection; never create or alter a newer session's socket. */
export function leaveEchoChannels(connection: Echo<"reverb"> | null, names: string[]): void {
    if (!connection) return;
    for (const name of names) {
        try { connection.leave(name); } catch { /* already disconnected */ }
    }
}

// Events already queued by the browser must not reach a replacement account.
function currentCallback<T extends unknown[]>(callback: (...args: T) => void): (...args: T) => void {
    const token = tokenStorage.get();
    return (...args) => { if (token && tokenStorage.get() === token) callback(...args); };
}

/** Subscribe to the current user's private channel for real-time bell updates. */
export function subscribeToUserChannel(
    userId: number,
    onNotification: (data: Record<string, unknown>) => void,
) {
    return getEcho()
        .private(`user.${userId}`)
        .listen(".notification.pushed", currentCallback(onNotification));
}

/**
 * What needs me changed by my own hand on another tab or device (read,
 * replied, dismissed, handled). Same private user channel as the bell.
 */
export function subscribeToAttention(
    userId: number,
    onChange: (data: { channel_id: number; reason: string }) => void,
) {
    return getEcho()
        .private(`user.${userId}`)
        .listen(".attention.changed", currentCallback(onChange));
}

/**
 * Run `onConnected` each time the socket (re)connects — after a dropped
 * connection or the laptop waking — so state missed while offline is fetched.
 */
export function onEchoConnected(onConnected: () => void): () => void {
    const conn = getEcho().connector?.pusher?.connection;
    if (!conn?.bind) return () => {};
    const guarded = currentCallback(onConnected);
    conn.bind("connected", guarded);
    return () => conn.unbind?.("connected", guarded);
}

/** Subscribe to a comment thread for real-time comment updates. */
export function subscribeToThread(
    model: string,
    id: number,
    onComment: (comment: Record<string, unknown>) => void,
) {
    return getEcho()
        .private(`thread.${model}.${id}`)
        .listen(".comment.posted", currentCallback(onComment));
}

/** Subscribe to a messaging channel (Phase 3). */
export function subscribeToChannel(
    channelId: number,
    onMessage: (msg: Record<string, unknown>) => void,
) {
    return getEcho()
        .private(`channel.${channelId}`)
        .listen(".message.sent", currentCallback(onMessage));
}

/**
 * Subscribe to reaction updates on a channel.
 *
 * The backend broadcasts a `reaction.updated` event on the same private channel
 * every time any member toggles a reaction. The payload is:
 *   { message_id: number; channel_id: number; reactions: Record<string, number[]> }
 *
 * Must be called on the same Echo private channel instance as subscribeToChannel
 * so both listeners share one WebSocket connection.
 */
export function subscribeToReaction(
    channelId: number,
    onReaction: (data: { message_id: number; channel_id: number; reactions: Record<string, number[]> }) => void,
) {
    return getEcho()
        .private(`channel.${channelId}`)
        .listen(".reaction.updated", currentCallback(onReaction) as (data: Record<string, unknown>) => void);
}

/**
 * Subscribe to read-pointer updates on a channel.
 *
 * The backend broadcasts `read.updated` on the same private channel whenever
 * a member's last_read_message_id advances. Payload:
 *   { channel_id: number; user_id: number; last_read_message_id: number }
 * One integer flips the ticks on every message that member has now read.
 */
export function subscribeToRead(
    channelId: number,
    onRead: (data: { channel_id: number; user_id: number; last_read_message_id: number }) => void,
) {
    return getEcho()
        .private(`channel.${channelId}`)
        .listen(".read.updated", currentCallback(onRead) as (data: Record<string, unknown>) => void);
}

/** Join a presence channel for typing indicators and online status. */
export function joinPresenceChannel(
    channelId: number,
    callbacks: {
        onHere:    (members: unknown[]) => void;
        onJoining: (member: unknown) => void;
        onLeaving: (member: unknown) => void;
        onTyping?:  (member: unknown) => void;
    },
) {
    const channel = getEcho()
        .join(`presence.channel.${channelId}`)
        .here(currentCallback(callbacks.onHere))
        .joining(currentCallback(callbacks.onJoining))
        .leaving(currentCallback(callbacks.onLeaving));

    if (callbacks.onTyping) {
        channel.listenForWhisper("typing", currentCallback(callbacks.onTyping));
    }

    return channel;
}

/** Send a typing whisper (client-to-client, not stored). */
export function whisperTyping(channelId: number, user: { id: number; name: string }) {
    getEcho()
        .join(`presence.channel.${channelId}`)
        .whisper("typing", user);
}
