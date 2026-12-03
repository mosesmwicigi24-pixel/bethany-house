/**
 * pushRegistration.ts — Plain async functions for push subscription management.
 *
 * Place at: src/lib/pushRegistration.ts
 *
 * These are NOT hooks — they're plain async functions that can be called
 * from anywhere including the Zustand auth store. The hook version
 * (usePushNotifications.ts) wraps these for use in React components.
 *
 * Uses dynamic import for pushApi to avoid circular dependency with the
 * auth store (pushApi → client.ts → tokenStorage, same as authApi).
 */

import { tokenStorage } from '@/api/client'

// ── URL-safe base64 → Uint8Array ──────────────────────────────────────────────

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
    const base64  = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
    const rawData = window.atob(base64)
    const output  = new Uint8Array(rawData.length)
    for (let i = 0; i < rawData.length; ++i) {
        output[i] = rawData.charCodeAt(i)
    }
    return output
}

// ── Register ──────────────────────────────────────────────────────────────────

export async function registerPush(expectedToken = tokenStorage.get()): Promise<void> {
    try {
        if (!expectedToken) return
        const current = () => tokenStorage.get() === expectedToken
        // Store app (People PR 8): the app holds the Expo push token; ask it
        // and hand the token to the server. No service worker involved.
        const { isNative, askNative } = await import('@/lib/native')
        if (isNative()) {
            const reply = await askNative<{ type: string; token?: string }>({ type: 'push:register' }, 'push:token')
            if (!reply?.token || !current()) return
            const { pushApi } = await import('@/api/push')
            if (!current()) return
            await pushApi.subscribeExpo(reply.token, expectedToken)
            return
        }
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) return

        // Same timeout guard — serviceWorker.ready hangs if SW not active
        const swTimeout = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('SW not ready')), 3000)
        )
        const registration = await Promise.race([
            navigator.serviceWorker.ready,
            swTimeout,
        ])
        if (!current()) return
        const { pushApi }  = await import('@/api/push')

        // Fetch VAPID key — silently abort if not configured
        const { public_key } = await pushApi.getVapidPublicKey()
        if (!public_key || !current()) return

        // Check existing subscription
        const existing = await registration.pushManager.getSubscription()
        if (!current()) return

        const subscription = existing ?? await registration.pushManager.subscribe({
            userVisibleOnly:      true,
            applicationServerKey: urlBase64ToUint8Array(public_key),
        })
        if (!current()) return

        // Upsert on server — safe to call on every login
        await pushApi.subscribe(subscription.toJSON() as PushSubscriptionJSON, expectedToken)

    } catch (err) {
        // Push is non-critical — permission denied, SW not ready, etc.
        console.warn('[Push] Registration skipped:', err)
    }
}

// ── Unregister ────────────────────────────────────────────────────────────────

export async function unregisterPush(expectedToken: string): Promise<void> {
    try {
        const current = () => tokenStorage.get() === expectedToken
        if (!expectedToken || !current()) return
        const { isNative, askNative } = await import('@/lib/native')
        if (isNative()) {
            const reply = await askNative<{ type: string; token?: string }>({ type: 'push:token?' }, 'push:token', 3000)
            if (!reply?.token || !current()) return
            const { pushApi } = await import('@/api/push')
            if (!current()) return
            await pushApi.unsubscribeExpo(reply.token, expectedToken)
            return
        }
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) return

        // navigator.serviceWorker.ready never rejects — it hangs forever if
        // no SW is active. Race it against a 2s timeout so logout is never blocked.
        const timeoutPromise = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('SW not ready')), 2000)
        )
        const registration = await Promise.race([
            navigator.serviceWorker.ready,
            timeoutPromise,
        ])
        if (!current()) return

        const subscription = await registration.pushManager.getSubscription()
        if (!subscription || !current()) return

        const endpoint    = subscription.endpoint
        const { pushApi } = await import('@/api/push')
        if (!current()) return
        // The browser subscription is shared by all users of this profile.
        // Logout removes only this account's server association; deleting the
        // browser-wide subscription here could break a newly signed-in user.
        await pushApi.unsubscribe(endpoint, expectedToken)

    } catch (err) {
        console.warn('[Push] Unregister skipped:', err)
    }
}
