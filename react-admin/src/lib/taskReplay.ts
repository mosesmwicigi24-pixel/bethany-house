/**
 * Replay the snapshot in enqueue order while preserving ordering per session.
 * A transient failure must prevent a later update or sign-out for the same
 * session from overtaking it. Other sessions remain independently replayable.
 * This does not serialize page writes with the worker, resolve stale counts,
 * preserve permanent refusals, or schedule a retry after a blocked replay.
 */
export interface QueuedTaskReplay {
    id: IDBValidKey;
    url: string;
    method?: string;
    token: string;
    body: unknown;
}

export async function replayTaskSnapshot(
    queue: QueuedTaskReplay[],
    send: (item: QueuedTaskReplay) => Promise<Response>,
    remove: (id: IDBValidKey) => Promise<void>,
    notifyRefusal: (response: Response) => Promise<void>,
): Promise<number> {
    const blocked = new Set<string>();
    let synced = 0;
    for (const item of queue) {
        if (blocked.has(item.token)) continue;
        try {
            const res = await send(item);
            const isSignOut = item.url === "/api/v1/admin/auth/logout";
            const isFinalRefusal = res.status >= 400 && res.status < 500
                // A PIN-locked session may become usable after unlock. Never
                // discard its work or let queued logout overtake it.
                && res.status !== 408 && res.status !== 423 && res.status !== 429;
            if (res.ok || isFinalRefusal) {
                await remove(item.id);
                if (!isSignOut && res.ok) synced++;
                else if (!isSignOut) await notifyRefusal(res);
            } else {
                blocked.add(item.token);
            }
        } catch {
            // Network or local persistence failure: do not let a later request
            // for this token (especially sign-out) pass the failed item.
            blocked.add(item.token);
        }
    }
    return synced;
}
