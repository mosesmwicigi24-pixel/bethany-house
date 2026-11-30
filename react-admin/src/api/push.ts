/**
 * push.ts - Web Push subscription API client.
 *
 * Place at: src/api/push.ts
 */

import { get, post, del, sessionBound } from './client'

export interface VapidKeyResponse {
    public_key: string
}

export const pushApi = {
    /** Fetch the VAPID public key from the server */
    getVapidPublicKey: () =>
        get<VapidKeyResponse>('/v1/admin/push/vapid-public-key'),

    /** Save a push subscription to the server */
    subscribe: (subscription: PushSubscriptionJSON, token?: string) =>
        post<{ message: string }>('/v1/admin/push/subscribe', subscription, token === undefined ? undefined : sessionBound(token, { nonInteractive: true })),

    /** Store app (People PR 8): the Expo push token for this install */
    subscribeExpo: (expo_token: string, token?: string) =>
        post<{ message: string }>('/v1/admin/push/subscribe-expo', { expo_token }, token === undefined ? undefined : sessionBound(token, { nonInteractive: true })),
    unsubscribeExpo: (expo_token: string, token?: string) =>
        post<{ message: string }>('/v1/admin/push/unsubscribe-expo', { expo_token }, token === undefined ? undefined : sessionBound(token, { nonInteractive: true })),

    /** Remove a push subscription from the server */
    unsubscribe: (endpoint: string, token?: string) =>
        del<{ message: string }>('/v1/admin/push/unsubscribe', {
            ...(token === undefined ? {} : sessionBound(token, { nonInteractive: true })),
            data: { endpoint },
        }),
}
