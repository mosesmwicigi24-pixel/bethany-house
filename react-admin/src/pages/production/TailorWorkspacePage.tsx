/**
 * TailorWorkspacePage  – /production/my-tasks
 *
 * Tasks are grouped by production order throughout both tabs.
 *
 * FOCUS TAB  — navigates order-by-order (not task-by-task).
 *   • Focus card shows the order's product, measurements, notes
 *   • Stage checklist below the card shows all tasks for that order;
 *     the current active task is highlighted with its action button
 *   • Prev / Next navigate between orders
 *   • Dots represent orders, not individual tasks
 *
 * QUEUE TAB  — orders as collapsible group headers with a progress bar,
 *   task rows indented underneath each order.
 *
 * COMPLETION FLOW, NOTE/SPECS DRAWERS, OFFLINE QUEUE — unchanged.
 */

import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import { PriorityBadge, DueBadge, daysUntil, orderMeasurements } from "@/components/production/productionUi";
import { businessToday } from "@/lib/businessDate";
import { get, put, post, sessionBound, tokenStorage } from "@/api/client";
import { useAuthStore } from "@/store/auth.store";
import { useToastStore } from "@/store/toast.store";
import { Spinner } from "@/components/ui/Spinner";
import { PullRefreshIndicator } from "@/components/pwa/PullRefreshIndicator";
import { usePullToRefresh } from "@/lib/usePullToRefresh";
import { enqueueOffline, isNetworkFailure, requestReplay } from "@/lib/offlineQueue";
import type { ApiError } from "@/types";

// ── Types ─────────────────────────────────────────────────────────────────────

interface MyTask {
    id: number;
    status: "pending" | "in_progress" | "completed" | "paused" | "failed";
    /** Pieces that have passed this stage (cumulative). Batch orders only. */
    quantity_done?: number;
    /** Per-colourway counts (batched orders only). */
    batch_progress?: { production_order_batch_id: number; quantity_done: number }[];
    estimated_hours?: number;
    actual_hours?: number;
    started_at?: string | null;
    completed_at?: string | null;
    notes?: string | null;
    /** Name of the unfinished earlier stage gating this one (null = free to start). */
    blocked_by_stage?: string | null;
    /** Position of this stage in the order's pipeline (snapshot at confirmation). */
    sequence?: number | null;
    stage: { id: number; name: string; slug: string; description?: string };
    production_order: {
        id: number;
        order_number: string;
        priority: "low" | "normal" | "high" | "urgent";
        due_date: string;
        status: string;
        quantity: number;
        /** The WHOLE order's progress (every bench), as numbers only. */
        progress?: { percent: number; finished: number; stages: number } | null;
        specifications?: Record<string, string> | null;
        measurements?: Record<string, string> | null;
        customer_preferences?: Record<string, string> | null;
        notes?: string | null;
        product_id: number;
        product?: {
            translations?: { name: string }[];
            images?: { image_url: string }[];
        };
        customer?: { first_name: string; last_name?: string } | null;
        /** Colourway batches — quantities sum to the order quantity. */
        batches?: { id: number; label: string; quantity: number; attributes?: Record<string, string> | null }[];
        material_allocations?: {
            material: { name: string; unit_of_measure: string };
            quantity_required: number | string;
            quantity_allocated?: number | string;
            quantity_used?: number | string;
        }[];
    };
}

// A group of tasks that all belong to the same production order.
interface OrderGroup {
    orderId: number;
    orderNumber: string;
    productName: string;
    imageUrl: string | undefined;
    customerName: string | null;
    priority: MyTask["production_order"]["priority"];
    dueDate: string;
    quantity: number;
    tasks: MyTask[]; // all tasks for this order (sorted by stage sort_order)
    activeTask: MyTask | null; // the task the tailor should work on right now
    completedCount: number;
    totalCount: number;
}

type TabId = "focus" | "queue";

// ── Helpers ───────────────────────────────────────────────────────────────────


function getProductName(task: MyTask) {
    return (
        task.production_order.product?.translations?.[0]?.name ??
        `Order ${task.production_order.order_number}`
    );
}

function getCustomerName(task: MyTask) {
    // The server resolves identity across all three routes (own customer_id →
    // sales-order snapshot → the order's customer record). The direct join is
    // kept only as a fallback for payloads that predate customer_label.
    const label = (task.production_order as { customer_label?: string | null }).customer_label;
    if (label) return label;
    const c = task.production_order.customer;
    // last_name is absent for roles without customers.view (first name only).
    return c ? [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || null : null;
}

// Status priority for picking the "active task" within an order group.
const TASK_STATUS_PRIORITY: Record<string, number> = {
    in_progress: 0,
    paused: 1,
    pending: 2,
    completed: 3,
    failed: 4,
};

// Group a flat task list into OrderGroups, sorted so groups with the most
// urgent / active tasks appear first.
function groupTasksByOrder(tasks: MyTask[]): OrderGroup[] {
    const map = new Map<number, MyTask[]>();
    for (const t of tasks) {
        const id = t.production_order.id;
        if (!map.has(id)) map.set(id, []);
        map.get(id)!.push(t);
    }

    const groups: OrderGroup[] = [];
    for (const [orderId, orderTasks] of map) {
        const rep = orderTasks[0];
        // The checklist reads in the order the garment is made — Cutting before
        // Finishing — not by status. Unsequenced (older) tasks go last.
        const sorted = [...orderTasks].sort(
            (a, b) =>
                (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) ||
                (TASK_STATUS_PRIORITY[a.status] ?? 99) - (TASK_STATUS_PRIORITY[b.status] ?? 99) ||
                a.id - b.id
        );
        // The stage to work on: one already under way, else the first that is
        // free to start — a stage still waiting on another bench is not
        // "active" just because it is pending.
        const open = (t: MyTask) => t.status === "pending" || t.status === "paused";
        const blocked = (t: MyTask) => !!t.blocked_by_stage && !t.started_at;
        const activeTask =
            sorted.find((t) => t.status === "in_progress") ??
            sorted.find((t) => open(t) && !blocked(t)) ??
            sorted.find(open) ??
            null;
        const completedCount = orderTasks.filter(
            (t) => t.status === "completed"
        ).length;

        groups.push({
            orderId,
            orderNumber: rep.production_order.order_number,
            productName: getProductName(rep),
            imageUrl: rep.production_order.product?.images?.[0]?.image_url,
            customerName: getCustomerName(rep),
            priority: rep.production_order.priority,
            dueDate: rep.production_order.due_date,
            quantity: rep.production_order.quantity,
            tasks: sorted,
            activeTask,
            completedCount,
            totalCount: orderTasks.length,
        });
    }

    // Keep the server's order — it ranks by risk of missing the deadline
    // (Intelligence #9), and re-sorting here by due date threw that away, so
    // Tailor Home's #1 was not the Focus #1. Only fully-done orders move last.
    // (Map preserves first-seen order, i.e. the server's.)
    return groups
        .map((g, i) => ({ g, i }))
        .sort((a, b) => {
            const aDone = a.g.completedCount === a.g.totalCount;
            const bDone = b.g.completedCount === b.g.totalCount;
            if (aDone !== bDone) return aDone ? 1 : -1;
            return a.i - b.i;
        })
        .map(({ g }) => g);
}

// ── Offline queue helper ───────────────────────────────────────────────────────

// ─── Workflow buckets ─────────────────────────────────────────────────────────
// The queue reads as a production line, not a table: every job sits in exactly
// one lane, and the lanes are ordered the way work actually flows. "What should
// I work on next?" is answered by the first non-empty lane.

type WorkflowState = "in_progress" | "qc_failed" | "ready" | "waiting" | "qc" | "done";

const WORKFLOW_SECTIONS: { id: WorkflowState; label: string; tone: string; hint: string }[] = [
    { id: "in_progress", label: "In progress",       tone: "text-brand-700 bg-brand-50 border-brand-200",     hint: "Pick up where you left off" },
    // Second, not buried in Completed: a garment she finished came back from
    // inspection. Nothing to tap yet; her manager decides the rework.
    { id: "qc_failed",   label: "Failed QC",         tone: "text-danger-700 bg-danger-light border-danger/30",     hint: "Your manager will decide the rework — nothing to do yet" },
    { id: "ready",       label: "Ready to start",    tone: "text-success-700 bg-success-50 border-success-200", hint: "Nothing is blocking these" },
    { id: "waiting",     label: "Waiting",           tone: "text-amber-700 bg-amber-50 border-amber-200",     hint: "Blocked by an earlier stage or missing materials" },
    { id: "qc",          label: "Ready for QC",      tone: "text-accent-700 bg-accent-50 border-accent-200",  hint: "Your part is done — awaiting quality check" },
    { id: "done",        label: "Completed",         tone: "text-surface-500 bg-surface-100 border-surface-200", hint: "" },
];

/** Materials this job is short of: required > allocated on any line. */
function materialShortfalls(group: OrderGroup) {
    const allocs = group.tasks[0]?.production_order?.material_allocations ?? [];
    return allocs.filter(
        (a) => Number(a.quantity_required ?? 0) > Number(a.quantity_allocated ?? 0),
    );
}

function workflowStateOf(group: OrderGroup): WorkflowState {
    const orderStatus = group.tasks[0]?.production_order?.status;
    if (orderStatus === "qc_pending") return "qc";
    if (orderStatus === "qc_failed") return "qc_failed";
    if (group.completedCount === group.totalCount && group.totalCount > 0) return "done";
    if (group.tasks.some((t) => t.status === "in_progress" || t.status === "paused")) return "in_progress";

    // Next task locked behind an earlier stage, or the job is short of materials
    // and nothing has started yet — either way it cannot begin right now.
    const next = group.activeTask;
    if (next?.blocked_by_stage) return "waiting";
    if (materialShortfalls(group).length > 0 && !group.tasks.some((t) => t.started_at)) return "waiting";

    return "ready";
}

// ── Elapsed timer hook ────────────────────────────────────────────────────────

function useElapsedTimer(task: MyTask | null): string | null {
    const [, forceRender] = useState(0);

    useEffect(() => {
        if (!task || task.status !== "in_progress" || !task.started_at) return;
        const id = setInterval(() => forceRender((n) => n + 1), 30_000);
        return () => clearInterval(id);
    }, [task?.status, task?.started_at]);

    if (!task || task.status !== "in_progress" || !task.started_at)
        return null;

    const elapsed = Math.floor(
        (Date.now() - new Date(task.started_at).getTime()) / 60_000
    );
    const h = Math.floor(elapsed / 60);
    const m = elapsed % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// ── Badges ────────────────────────────────────────────────────────────────────

// Priority and due badges: the shared Production design language
// (components/production/productionUi) — the same words on every surface.

// ── Right drawer ──────────────────────────────────────────────────────────────

function RightDrawer({
    open,
    onClose,
    title,
    children,
}: {
    open: boolean;
    onClose: () => void;
    title: string;
    children: React.ReactNode;
}) {
    useEffect(() => {
        if (open) document.body.style.overflow = "hidden";
        else document.body.style.overflow = "";
        return () => {
            document.body.style.overflow = "";
        };
    }, [open]);

    return (
        <div
            className={clsx(
                "fixed inset-0 z-50 flex justify-end transition-all duration-200",
                open ? "pointer-events-auto" : "pointer-events-none"
            )}
        >
            <div
                className={clsx(
                    "absolute inset-0 bg-black/40 transition-opacity duration-200",
                    open ? "opacity-100" : "opacity-0"
                )}
                onClick={onClose}
            />
            <div
                className={clsx(
                    "relative w-[85vw] max-w-sm bg-white h-full flex flex-col shadow-2xl transition-transform duration-200",
                    open ? "translate-x-0" : "translate-x-full"
                )}
            >
                <div className="flex items-center gap-3 px-4 py-3.5 border-b border-line shrink-0">
                    <button
                        onClick={onClose}
                        className="tap-target w-8 h-8 flex items-center justify-center rounded-xl bg-surface-100 text-surface-600 active:bg-surface-200 transition-colors"
                        aria-label="Close"
                    >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                        </svg>
                    </button>
                    <span className="font-bold text-sm text-surface-900 flex-1">
                        {title}
                    </span>
                </div>
                <div className="overflow-y-auto flex-1 pb-safe">
                    {children}
                </div>
            </div>
        </div>
    );
}

// ── Pause ─────────────────────────────────────────────────────────────────────
// A tailor stopping for a break, the end of a shift or missing materials can
// say so: the stage shows as paused (amber) until Resume. The server already
// supported it; My Tasks had no button.

function PauseButton({ onPause, disabled }: { onPause: () => void; disabled: boolean }) {
    return (
        <button
            onClick={() => {
                navigator.vibrate?.(30);
                onPause();
            }}
            disabled={disabled}
            aria-label="Pause this stage"
            className="flex items-center justify-center gap-1.5 min-h-12 px-4 rounded-xl bg-warning-light text-warning-dark border border-warning text-sm font-bold active:bg-warning/20 transition-colors disabled:opacity-50"
        >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25v13.5m-7.5-13.5v13.5" />
            </svg>
            Pause
        </button>
    );
}

// ── Piece counts ──────────────────────────────────────────────────────────────
// A tap shows at once and is never lost. The server takes an ABSOLUTE count,
// so the screen keeps one "wanted" number per stage (and batch) and sends the
// latest one; taps made while a send is in flight fold into the next send.
// Before this, each tap sent "server value + step" from a number that had not
// refreshed yet, so two quick +1s were recorded as one (audit F2).

const countKey = (taskId: number, batchId?: number) => `${taskId}:${batchId ?? 0}`;

function usePieceCounts(onRefused: (message: string) => void, onQueued: () => void) {
    const qc = useQueryClient();
    const sessionScope = useAuthStore((s) => s.sessionScope);
    const [overlay, setOverlay] = useState<Record<string, number>>({});
    const wanted = useRef<Record<string, number>>({});
    const sending = useRef<Set<string>>(new Set());

    const forget = (key: string) => {
        delete wanted.current[key];
        setOverlay((o) => {
            const { [key]: _gone, ...rest } = o;
            return rest;
        });
    };

    const flush = async (key: string, taskId: number, token: string, batchId?: number) => {
        const current = () => useAuthStore.getState().sessionScope === sessionScope
            && useAuthStore.getState().token === token && tokenStorage.get() === token;
        sending.current.add(key);
        try {
            let sent: number | undefined;
            while (wanted.current[key] !== undefined && wanted.current[key] !== sent) {
                sent = wanted.current[key];
                await post(`/v1/tailor/tasks/${taskId}/progress`, { quantity_done: sent, batch_id: batchId }, sessionBound(token));
                // Refresh before letting go of the shown number, so the card
                // never flashes back to the stale count.
                if (current() && wanted.current[key] === sent) {
                    await qc.invalidateQueries({ queryKey: ["my-tasks"] });
                }
            }
            forget(key);
        } catch (e: any) {
            if (isNetworkFailure(e) && wanted.current[key] !== undefined) {
                // No connection: the count is kept on this device and sent
                // when it comes back. The number stays on screen meanwhile
                // (the overlay is cleared once the worker reports the sync).
                try {
                    await enqueueOffline({
                        url: `/api/v1/tailor/tasks/${taskId}/progress`,
                        method: "POST",
                        body: { quantity_done: wanted.current[key], batch_id: batchId },
                        // Stable across page reloads; enqueueOffline partitions
                        // deduplication by the captured account token.
                        dedupeKey: `progress:${countKey(taskId, batchId)}`,
                    }, token);
                    if (current()) onQueued();
                    return;
                } catch {
                    // Could not even store it: fall through to the refusal.
                }
            }
            // Refused (gate, ceiling, order closed) or failed: show the
            // server's own reason and fall back to the true count.
            forget(key);
            if (current()) {
                onRefused(e?.message ?? "Could not record progress");
                qc.invalidateQueries({ queryKey: ["my-tasks"] });
            }
        } finally {
            sending.current.delete(key);
        }
    };

    const record = (task: MyTask, next: number, batchId?: number) => {
        const auth = useAuthStore.getState();
        if (!auth.token || auth.sessionScope !== sessionScope || tokenStorage.get() !== auth.token) return;
        const key = `${sessionScope}:${countKey(task.id, batchId)}`;
        wanted.current[key] = next;
        setOverlay((o) => ({ ...o, [key]: next }));
        navigator.vibrate?.(30);
        if (!sending.current.has(key)) void flush(key, task.id, auth.token, batchId);
    };

    /** The count to show: the tailor's latest tap, else the server's. */
    const shown = (taskId: number, batchId: number | undefined, server: number) =>
        overlay[`${sessionScope}:${countKey(taskId, batchId)}`] ?? server;

    /** After an offline sync: let the refreshed server counts show again. */
    const clearSettled = () => {
        for (const key of Object.keys(wanted.current)) {
            if (!sending.current.has(key)) forget(key);
        }
    };

    return { record, shown, clearSettled };
}

// ── Note drawer ───────────────────────────────────────────────────────────────

function NoteDrawer({
    task,
    open,
    onClose,
    onSaved,
}: {
    task: MyTask;
    open: boolean;
    onClose: () => void;
    onSaved: () => void;
}) {
    const toast = useToastStore();
    const [text, setText] = useState("");
    const [saving, setSaving] = useState(false);

    const handleSave = async () => {
        if (!text.trim()) return;
        setSaving(true);
        try {
            // Lands in the order's chat thread, where the team already talks
            // about this job (the old route did not exist).
            await post(`/v1/tailor/tasks/${task.id}/note`, { note: text.trim() });
            toast.success("Note added to the order chat");
            setText("");
            onSaved();
            onClose();
        } catch (e: any) {
            toast.error(e?.message ?? "Failed to save note");
        } finally {
            setSaving(false);
        }
    };

    return (
        <RightDrawer open={open} onClose={onClose} title="Add note">
            <div className="p-4 space-y-3">
                <p className="text-xs text-surface-500">
                    Posted to the chat for{" "}
                    <span className="font-semibold text-surface-700">
                        {task.production_order.order_number}
                    </span>
                    {task.stage?.name ? ` as a ${task.stage.name} note` : ""}, so
                    everyone on this order sees it.
                </p>
                <textarea
                    className="input resize-none w-full"
                    rows={6}
                    placeholder="e.g. Adjusted sleeve length by 0.5cm…"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    autoFocus
                />
                <button
                    onClick={handleSave}
                    disabled={saving || !text.trim()}
                    className="w-full py-3.5 rounded-xl bg-brand-500 text-white font-bold text-sm disabled:opacity-50 active:bg-brand-600 transition-colors tap-target flex items-center justify-center gap-2"
                >
                    {saving ? (
                        <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    ) : (
                        <>
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                            </svg>
                            Save note
                        </>
                    )}
                </button>
            </div>
        </RightDrawer>
    );
}

// ── Specs drawer ──────────────────────────────────────────────────────────────

function SpecsDrawer({
    task,
    open,
    onClose,
}: {
    task: MyTask;
    open: boolean;
    onClose: () => void;
}) {
    const order = task.production_order;
    // Same order as the Focus card: the clergy sheet's, gender as a line of
    // its own rather than a tile.
    const { gender, body: measurementRows } = orderMeasurements(order.measurements);
    const hasMeasurements = measurementRows.length > 0;
    const hasSpecs =
        order.specifications && Object.keys(order.specifications).length > 0;
    const hasPrefs =
        order.customer_preferences &&
        Object.keys(order.customer_preferences).length > 0;
    const hasMaterials =
        order.material_allocations && order.material_allocations.length > 0;

    return (
        <RightDrawer open={open} onClose={onClose} title="Order specs">
            <div className="p-4 space-y-5">
                <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs text-surface-500">
                        {order.order_number}
                    </span>
                    <PriorityBadge priority={order.priority} />
                    <DueBadge date={order.due_date} />
                    <span className="text-xs text-surface-500">
                        Qty: {order.quantity}
                    </span>
                </div>

                {task.stage.description && (
                    <div className="rounded-xl bg-brand-50 border border-brand-100 p-3">
                        <p className="text-2xs font-bold text-brand-700 uppercase tracking-widest mb-1">
                            Stage notes
                        </p>
                        <p className="text-xs text-brand-900">
                            {task.stage.description}
                        </p>
                    </div>
                )}

                {hasMeasurements && (
                    <div>
                        <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest mb-2">
                            Measurements{gender ? ` · ${gender}` : ""}
                        </p>
                        <div className="grid grid-cols-2 gap-2">
                            {measurementRows.map(
                                ([k, v]) => (
                                    <div
                                        key={k}
                                        className="rounded-xl bg-surface-50 border border-line px-3 py-2.5 flex flex-col gap-0.5"
                                    >
                                        <span className="text-2xs text-surface-500 uppercase tracking-wide">
                                            {k}
                                        </span>
                                        <span className="text-xl font-bold text-surface-900 leading-none">
                                            {v}
                                        </span>
                                    </div>
                                )
                            )}
                        </div>
                    </div>
                )}

                {hasSpecs && (
                    <div>
                        <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest mb-2">
                            Specifications
                        </p>
                        <div className="card p-3 space-y-2">
                            {Object.entries(order.specifications!).map(
                                ([k, v]) => (
                                    <div
                                        key={k}
                                        className="flex justify-between gap-2 border-b border-surface-50 last:border-0 pb-2 last:pb-0"
                                    >
                                        <span className="text-xs text-surface-500">
                                            {k}
                                        </span>
                                        <span className="text-xs font-semibold text-surface-900 text-right">
                                            {v}
                                        </span>
                                    </div>
                                )
                            )}
                        </div>
                    </div>
                )}

                {hasPrefs && (
                    <div>
                        <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest mb-2">
                            Customer preferences
                        </p>
                        <div className="card p-3 space-y-2">
                            {Object.entries(order.customer_preferences!).map(
                                ([k, v]) => (
                                    <div
                                        key={k}
                                        className="flex justify-between gap-2 border-b border-surface-50 last:border-0 pb-2 last:pb-0"
                                    >
                                        <span className="text-xs text-surface-500">
                                            {k}
                                        </span>
                                        <span className="text-xs font-semibold text-surface-900 text-right">
                                            {v}
                                        </span>
                                    </div>
                                )
                            )}
                        </div>
                    </div>
                )}

                {hasMaterials && (
                    <div>
                        <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest mb-2">
                            Materials
                        </p>
                        {/* Allocated / required, as on the Focus card — the
                            drawer showed only "required", so a short job read
                            as fully supplied. */}
                        <div className="card p-3 space-y-2">
                            {order.material_allocations!.map((a, i) => {
                                const req   = Number(a.quantity_required ?? 0);
                                const alloc = Number(a.quantity_allocated ?? 0);
                                const short = req > alloc;
                                return (
                                    <div
                                        key={i}
                                        className="flex justify-between gap-2 border-b border-surface-50 last:border-0 pb-2 last:pb-0"
                                    >
                                        <span className="text-xs text-surface-500">
                                            {a.material.name}
                                        </span>
                                        <span className={clsx("text-xs font-semibold tabular-nums",
                                            short ? "text-amber-700" : "text-surface-900")}>
                                            {alloc}/{req} {a.material.unit_of_measure}
                                            {short && " · short"}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {!hasMeasurements &&
                    !hasSpecs &&
                    !hasPrefs &&
                    !hasMaterials && (
                        <p className="text-sm text-surface-500 text-center py-6">
                            No specifications recorded for this order.
                        </p>
                    )}
            </div>
        </RightDrawer>
    );
}

// ── Completion screen ─────────────────────────────────────────────────────────

function CompletionScreen({
    completedTask,
    nextGroup,
    onStartNext,
    onBackToQueue,
}: {
    completedTask: MyTask;
    nextGroup: OrderGroup | null;
    onStartNext: (group: OrderGroup) => void;
    onBackToQueue: () => void;
}) {
    const [visible, setVisible] = useState(false);

    useEffect(() => {
        requestAnimationFrame(() => setVisible(true));
        navigator.vibrate?.([50, 30, 100, 30, 200]);
    }, []);

    const nextTask = nextGroup?.activeTask ?? null;

    return (
        <div
            className={clsx(
                "flex flex-col items-center transition-all duration-300",
                visible
                    ? "opacity-100 translate-y-0"
                    : "opacity-0 translate-y-4"
            )}
        >
            <div className="flex flex-col items-center pt-10 pb-6">
                <div className="w-20 h-20 rounded-full bg-success-light border-2 border-success flex items-center justify-center mb-4">
                    <svg className="w-10 h-10 text-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                    </svg>
                </div>
                <p className="text-xl font-bold text-surface-900">
                    Stage done!
                </p>
                <p className="text-xs text-surface-500 mt-1">
                    {getProductName(completedTask)} ·{" "}
                    {completedTask.stage.name}
                </p>
            </div>

            <div className="w-full px-4 space-y-3">
                {nextGroup && nextTask ? (
                    <>
                        <div className="card p-4 bg-brand-50 border-brand-100 border">
                            <p className="text-2xs font-bold text-brand-500 uppercase tracking-widest mb-2">
                                Up next
                            </p>
                            <div className="flex items-center gap-3">
                                {nextGroup.imageUrl ? (
                                    <img
                                        src={nextGroup.imageUrl}
                                        alt={nextGroup.productName}
                                        className="w-12 h-12 rounded-xl object-contain bg-white border border-brand-100 shrink-0"
                                    />
                                ) : (
                                    <div className="w-12 h-12 rounded-xl bg-brand-100 flex items-center justify-center shrink-0">
                                        <svg className="w-6 h-6 text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18" />
                                        </svg>
                                    </div>
                                )}
                                <div className="flex-1 min-w-0">
                                    <p className="font-bold text-surface-900 text-sm truncate">
                                        {nextGroup.productName}
                                    </p>
                                    <div className="flex items-center gap-2 mt-1 flex-wrap">
                                        <span className="text-xs font-medium text-brand-700">
                                            {nextTask.stage.name}
                                        </span>
                                        <DueBadge date={nextGroup.dueDate} />
                                    </div>
                                </div>
                            </div>
                        </div>

                        <button
                            onClick={() => onStartNext(nextGroup)}
                            className="w-full py-4 rounded-xl bg-brand-500 text-white font-bold text-base active:bg-brand-600 transition-colors tap-target flex items-center justify-center gap-2"
                        >
                            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.348a1.125 1.125 0 010 1.971l-11.54 6.347a1.125 1.125 0 01-1.667-.985V5.653z" />
                            </svg>
                            Start next task
                        </button>
                    </>
                ) : (
                    <div className="card p-6 text-center">
                        <p className="text-2xl mb-2">🎉</p>
                        <p className="font-bold text-surface-900">
                            All tasks done!
                        </p>
                        <p className="text-xs text-surface-500 mt-1">
                            You've cleared your queue.
                        </p>
                    </div>
                )}

                <button
                    onClick={onBackToQueue}
                    className="w-full py-3 rounded-xl border border-surface-200 text-surface-600 font-medium text-sm active:bg-surface-50 transition-colors tap-target flex items-center justify-center gap-2"
                >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 10h16M4 14h12M4 18h8" />
                    </svg>
                    Back to queue
                </button>
            </div>
        </div>
    );
}

// ── Inline detail sections ────────────────────────────────────────────────────
// The specs drawer's content, foldable and in place. A tailor at the machine
// reads measurements constantly but fabric specs and preferences only at the
// start of a job — so measurements open by default and the rest sit collapsed
// as one labelled row each. One tap opens them where the eye already is,
// instead of a round-trip through the side drawer.

function InlineDetail({
    label,
    count,
    defaultOpen = false,
    alert,
    children,
}: {
    label: string;
    count: number;
    defaultOpen?: boolean;
    /** Short warning chip shown on the header even while collapsed. */
    alert?: string | null;
    children: React.ReactNode;
}) {
    const [open, setOpen] = useState(defaultOpen);
    if (count === 0) return null;
    return (
        <div className="bg-white/80 border border-line rounded-xl overflow-hidden">
            <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                className="w-full flex items-center gap-2 px-3 py-2 tap-target"
            >
                <span className="text-2xs font-bold text-surface-600 uppercase tracking-widest">
                    {label}
                </span>
                <span className="text-2xs font-semibold text-surface-500">
                    {count}
                </span>
                {alert && (
                    <span className="text-2xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-1.5 py-0.5">
                        {alert}
                    </span>
                )}
                <svg
                    className={clsx(
                        "w-3.5 h-3.5 text-surface-500 ml-auto transition-transform",
                        open && "rotate-180"
                    )}
                    fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}
                >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
            </button>
            {open && <div className="px-3 pb-2.5">{children}</div>}
        </div>
    );
}

/** Label-left / value-right rows for free-text pairs (specs, preferences). */
function KvRows({ entries }: { entries: [string, string][] }) {
    return (
        <div className="space-y-1">
            {entries.map(([k, v]) => (
                <div key={k} className="flex items-baseline justify-between gap-3">
                    <span className="text-2xs text-surface-500 capitalize shrink-0">
                        {k.replace(/_/g, " ")}
                    </span>
                    <span className="text-xs font-semibold text-surface-800 text-right break-words min-w-0">
                        {v}
                    </span>
                </div>
            ))}
        </div>
    );
}

// ── Focus card ────────────────────────────────────────────────────────────────
// Shows the order summary at the top, then a stage checklist for all tasks
// in this order. The active task is highlighted with its action button inline.

function FocusCard({
    group,
    onAction,
    onProgress,
    countOf,
    isActing,
    onNoteOpen,
    onSpecsOpen,
}: {
    group: OrderGroup;
    onAction: (task: MyTask, action: "start" | "complete" | "pause") => void;
    onProgress: (task: MyTask, quantityDone: number, batchId?: number) => void;
    /** Shown count: the tailor's latest tap while it is being saved, else the server's. */
    countOf: (taskId: number, batchId: number | undefined, server: number) => number;
    isActing: boolean;
    onNoteOpen: () => void;
    onSpecsOpen: () => void;
}) {
    // Which colourway the steppers apply to (batched orders). Defaults to the
    // first batch that still has pieces to count.
    const [activeBatchId, setActiveBatchId] = useState<number | null>(null);

    const elapsed = useElapsedTimer(group.activeTask);
    const order = group.activeTask?.production_order ?? null;
    const orderProgress = (group.activeTask ?? group.tasks[0])?.production_order.progress ?? null;
    const isOverdue =
        daysUntil(group.dueDate) < 0 &&
        group.completedCount < group.totalCount;

    const borderCls = isOverdue
        ? "border-danger"
        : group.activeTask?.status === "in_progress"
        ? "border-brand-400"
        : group.activeTask?.status === "paused"
        ? "border-warning"
        : "border-surface-200";

    const bgCls = isOverdue
        ? "bg-danger-light/20"
        : group.activeTask?.status === "in_progress"
        ? "bg-brand-50/60"
        : group.activeTask?.status === "paused"
        ? "bg-warning-light/40"
        : "bg-white";

    // Gender is an identity fact, not a body measurement — it belongs beside the
    // garment name, and repeating it as a measurement tile wasted a slot in the
    // grid. Pulled out here and excluded from the list below.
    // In the clergy sheet's order (Neck, Shoulders, Sleeves, …), as the shop
    // measures — not the order the keys happened to be typed in.
    const { gender, body: bodyMeasurements } = orderMeasurements(order?.measurements);
    const hasMeasurements = bodyMeasurements.length > 0;

    // The rest of the drawer's content, ready for the inline sections below.
    const specs = Object.entries(order?.specifications ?? {}).filter(([, v]) => v);
    const prefs = Object.entries(order?.customer_preferences ?? {}).filter(([, v]) => v);
    const materials = order?.material_allocations ?? [];
    const shortCount = materials.filter(
        (a) => Number(a.quantity_required ?? 0) > Number(a.quantity_allocated ?? 0)
    ).length;

    return (
        <div className="space-y-3">
            {/* ── Order summary card ── */}
            <div className={clsx("rounded-2xl border-2 overflow-hidden", borderCls, bgCls)}>
                <div className="p-4 flex gap-3 items-start">
                    {group.imageUrl ? (
                        <img
                            src={group.imageUrl}
                            alt={group.productName}
                            className="w-14 h-14 rounded-xl object-contain bg-surface-100 border border-line shrink-0"
                        />
                    ) : (
                        <div className="w-14 h-14 rounded-xl bg-surface-100 flex items-center justify-center shrink-0 text-surface-500">
                            <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
                                <path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18" />
                            </svg>
                        </div>
                    )}

                    <div className="flex-1 min-w-0">
                        {/* WHOSE it is leads when there is a customer — that is the
                            question the floor asks first. The garment drops to a
                            supporting line beneath. Stock orders have no customer,
                            so there the garment stays the headline. */}
                        {group.customerName ? (
                            <>
                                <p className="font-bold text-surface-900 text-base leading-snug truncate">
                                    {group.customerName}
                                </p>
                                <p className="text-[13px] font-medium text-surface-600 leading-snug truncate">
                                    {group.productName}
                                    {gender && <span className="text-surface-500"> · {gender}</span>}
                                </p>
                            </>
                        ) : (
                            <p className="font-bold text-surface-900 text-base leading-snug truncate">
                                {group.productName}
                                {gender && <span className="text-surface-500 font-medium"> · {gender}</span>}
                            </p>
                        )}
                        <p className="font-mono text-2xs text-surface-500 mt-0.5">
                            {group.orderNumber}
                        </p>
                        <div className="flex items-center gap-2 flex-wrap mt-1.5">
                            <PriorityBadge priority={group.priority} />
                            <DueBadge date={group.dueDate} />
                            <span className="text-2xs text-surface-500">
                                Qty {group.quantity}
                            </span>
                        </div>
                    </div>

                    {/* Timer */}
                    {elapsed && (
                        <div className="shrink-0 flex flex-col items-end">
                            <span className="text-lg font-bold font-mono text-brand-700 leading-none tabular-nums">
                                {elapsed}
                            </span>
                            <span className="text-2xs text-surface-500 mt-0.5">
                                on task
                            </span>
                        </div>
                    )}
                </div>

                {/* Order notes alert */}
                {order?.notes && (
                    <div className="mx-4 mb-3 flex gap-2 items-start bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                        <svg className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                        </svg>
                        <p className="text-xs text-amber-800 leading-relaxed whitespace-pre-line">
                            {order.notes}
                        </p>
                    </div>
                )}

                {/* Order details — measurements open, the rest folded. What used
                    to need the side drawer (fabric specs, customer preferences,
                    materials) now sits one tap away under the same card. */}
                {(hasMeasurements || specs.length > 0 || prefs.length > 0 || materials.length > 0) && (
                    <div className="mx-4 mb-4 space-y-2">
                        {hasMeasurements && (
                            <InlineDetail label="Measurements" count={bodyMeasurements.length} defaultOpen>
                                {/* ONE panel, label-left / value-right, two scannable
                                    columns — nine numbers in a third of the height
                                    the old bordered tiles burned. */}
                                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-0.5">
                                    {bodyMeasurements.map(([k, v]) => (
                                        <div
                                            key={k}
                                            className="flex items-baseline justify-between gap-2 min-w-0 py-0.5"
                                        >
                                            <span className="text-2xs text-surface-500 truncate">
                                                {k}
                                            </span>
                                            <span className="text-[13px] font-bold text-surface-900 tabular-nums shrink-0">
                                                {v}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </InlineDetail>
                        )}

                        {specs.length > 0 && (
                            <InlineDetail label="Specifications" count={specs.length}>
                                <KvRows entries={specs} />
                            </InlineDetail>
                        )}

                        {prefs.length > 0 && (
                            <InlineDetail label="Preferences" count={prefs.length}>
                                <KvRows entries={prefs} />
                            </InlineDetail>
                        )}

                        {materials.length > 0 && (
                            <InlineDetail
                                label="Materials"
                                count={materials.length}
                                alert={shortCount > 0 ? `${shortCount} short` : null}
                            >
                                <div className="space-y-1">
                                    {materials.map((a, i) => {
                                        const req   = Number(a.quantity_required ?? 0);
                                        const alloc = Number(a.quantity_allocated ?? 0);
                                        const short = req > alloc;
                                        return (
                                            <div key={i} className="flex items-baseline justify-between gap-3">
                                                <span className="text-2xs text-surface-500 min-w-0 truncate">
                                                    {a.material.name}
                                                </span>
                                                <span className={clsx(
                                                    "text-xs font-semibold tabular-nums shrink-0",
                                                    short ? "text-amber-700" : "text-surface-800",
                                                )}>
                                                    {alloc}/{req} {a.material.unit_of_measure}
                                                    {short && " · short"}
                                                </span>
                                            </div>
                                        );
                                    })}
                                </div>
                            </InlineDetail>
                        )}
                    </div>
                )}
            </div>

            {/* ── Stage checklist ── */}
            <div className="card overflow-hidden">
                {/* Progress header */}
                <div className="px-3 pt-3 pb-2">
                    <div className="flex items-baseline justify-between gap-2 mb-1.5">
                        <span className="text-2xs font-bold text-surface-500 uppercase tracking-widest whitespace-nowrap">
                            Your stages
                        </span>
                        <span className="text-2xs font-semibold text-surface-500 whitespace-nowrap">
                            {group.completedCount}/{group.totalCount} done
                        </span>
                    </div>
                    {/* Progress bar: the WHOLE order (every bench), not just
                        this tailor's stages — "2/2 done" could show on an
                        order that was far from finished. */}
                    <div className="h-1 w-full bg-surface-100 rounded-full overflow-hidden">
                        <div
                            className="h-full bg-brand-500 rounded-full transition-all duration-500"
                            style={{
                                width: `${orderProgress
                                    ? orderProgress.percent
                                    : group.totalCount > 0
                                        ? (group.completedCount / group.totalCount) * 100
                                        : 0}%`,
                            }}
                        />
                    </div>
                    {orderProgress && (
                        <p className="mt-1.5 text-2xs font-semibold text-surface-600">
                            Whole order {orderProgress.percent}% · {orderProgress.finished}/{group.quantity} finished
                        </p>
                    )}
                </div>

                {/* Task rows */}
                <div className="divide-y divide-line">
                    {group.tasks.map((task) => {
                        const isActive = task.id === group.activeTask?.id;
                        const isDone = task.status === "completed";
                        const isPaused = task.status === "paused";
                        const isInProgress = task.status === "in_progress";
                        const isBlocked = !!task.blocked_by_stage && !task.started_at;
                        const canStart =
                            !isBlocked &&
                            (task.status === "pending" ||
                             task.status === "paused");
                        const canComplete = task.status === "in_progress";

                        return (
                            <div
                                key={task.id}
                                className={clsx(
                                    // Row content WRAPS. It used to be one rigid
                                    // non-wrapping flex, so on a batched order the
                                    // "0/40 +1 +5 +10 −1" stepper simply ran past
                                    // the right edge of the card and was
                                    // unreachable. Now it drops to a second line.
                                    "flex items-center gap-2 flex-wrap px-3 py-2 transition-colors",
                                    isActive && !isDone
                                        ? "bg-brand-50/60"
                                        : ""
                                )}
                            >
                                {/* Stage status icon — 20px, was 24px */}
                                {isDone ? (
                                    <div className="w-5 h-5 rounded-full bg-success-light border border-success flex items-center justify-center shrink-0">
                                        <svg className="w-2.5 h-2.5 text-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                                        </svg>
                                    </div>
                                ) : isInProgress ? (
                                    <div className="w-5 h-5 rounded-full border-2 border-brand-500 bg-brand-50 flex items-center justify-center shrink-0">
                                        <div className="w-1.5 h-1.5 rounded-full bg-brand-500 animate-pulse" />
                                    </div>
                                ) : isPaused ? (
                                    <div className="w-5 h-5 rounded-full border-2 border-warning bg-warning-light/40 flex items-center justify-center shrink-0">
                                        <div className="w-1.5 h-1.5 rounded-full bg-warning" />
                                    </div>
                                ) : (
                                    <div className="w-5 h-5 rounded-full border-2 border-surface-200 bg-surface-50 shrink-0" />
                                )}

                                {/* Stage name — a floor of 7.5rem. With plain
                                    min-w-0 the "Waiting on …" badge plus the
                                    batch steppers could squeeze the name down to
                                    a single letter ("F." for Finishing); with a
                                    floor, the trailing controls wrap to the next
                                    line and the name stays readable. */}
                                <span
                                    className={clsx(
                                        "flex-1 min-w-[7.5rem] truncate text-[13px]",
                                        isDone
                                            ? "line-through text-surface-500"
                                            : isActive
                                            ? "font-semibold text-surface-900"
                                            : "text-surface-500"
                                    )}
                                >
                                    {task.stage.name}
                                </span>

                                {/* Locked: say why, instead of silently hiding Start */}
                                {isBlocked && !isDone && !isInProgress && (
                                    <span className="flex items-center gap-1 min-w-0 text-2xs font-semibold text-surface-500 bg-surface-100 border border-surface-200 rounded-full px-1.5 py-0.5 shrink">
                                        <svg className="w-2.5 h-2.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" />
                                        </svg>
                                        <span className="truncate">Waiting on {task.blocked_by_stage}</span>
                                    </span>
                                )}

                                {/* Inline action for the active task */}
                                {isActive && !isDone && (
                                    <div onClick={(e) => e.stopPropagation()}>
                                        {canStart && (
                                            <button
                                                onClick={() => {
                                                    navigator.vibrate?.(40);
                                                    onAction(task, "start");
                                                }}
                                                disabled={isActing}
                                                className="flex items-center justify-center gap-1.5 min-h-12 px-4 rounded-xl bg-brand-500 text-white text-sm font-bold active:bg-brand-600 transition-colors disabled:opacity-50"
                                            >
                                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.348a1.125 1.125 0 010 1.971l-11.54 6.347a1.125 1.125 0 01-1.667-.985V5.653z" />
                                                </svg>
                                                {task.status === "paused"
                                                    ? "Resume"
                                                    : "Start"}
                                            </button>
                                        )}
                                        {isInProgress && (
                                            <PauseButton
                                                disabled={isActing}
                                                onPause={() => onAction(task, "pause")}
                                            />
                                        )}
                                        {(order?.quantity ?? 1) > 1 && !isBlocked && (task.status === "in_progress" || task.status === "pending" || task.status === "paused") && (() => {
                                            // Batched orders count per colourway: pick a batch
                                            // chip, then the same +1/+5/+10 apply to it. The
                                            // task total stays derived — blue + green = overall.
                                            const batches = order?.batches ?? [];
                                            const serverDoneOf = (bid: number) =>
                                                task.batch_progress?.find((r) => r.production_order_batch_id === bid)?.quantity_done ?? 0;
                                            const doneOf = (bid: number) => countOf(task.id, bid, serverDoneOf(bid));
                                            const batch = batches.length
                                                ? (batches.find((b) => b.id === activeBatchId)
                                                    ?? batches.find((b) => doneOf(b.id) < b.quantity)
                                                    ?? batches[0])
                                                : null;
                                            const cap  = batch ? batch.quantity : order!.quantity;
                                            const done = batch ? doneOf(batch.id) : countOf(task.id, undefined, task.quantity_done ?? 0);
                                            // Overall = server total + this batch's unsaved taps.
                                            const overall = (task.quantity_done ?? 0) + (batch ? done - serverDoneOf(batch.id) : 0);
                                            return (
                                                <div className="space-y-1.5">
                                                    {batches.length > 0 && (
                                                        <div className="flex items-center gap-1 flex-wrap">
                                                            {batches.map((b) => {
                                                                const d = doneOf(b.id);
                                                                const on = batch?.id === b.id;
                                                                const full = d >= b.quantity;
                                                                return (
                                                                    <button key={b.id} onClick={() => setActiveBatchId(b.id)}
                                                                        className={clsx(
                                                                            "text-2xs font-bold px-1.5 py-0.5 rounded-full border transition-colors",
                                                                            on ? "bg-brand-600 text-white border-brand-600"
                                                                               : full ? "bg-success-50 text-success-700 border-success-200"
                                                                               : "bg-white text-surface-600 border-surface-200",
                                                                        )}>
                                                                        {full && !on ? "✓ " : ""}{b.label} {d}/{b.quantity}
                                                                    </button>
                                                                );
                                                            })}
                                                        </div>
                                                    )}
                                                    <div className="flex items-center gap-1 flex-wrap">
                                                        <span className="text-xs font-bold tabular-nums text-surface-700">
                                                            {done}<span className="text-surface-500 font-medium">/{cap}</span>
                                                            {batch && (
                                                                <span className="text-2xs text-surface-500 font-medium ml-1.5">
                                                                    overall {overall}/{order!.quantity}
                                                                </span>
                                                            )}
                                                        </span>
                                                        {[1, 5, 10].map((step) => (
                                                            <button key={step}
                                                                onClick={() => onProgress(task, Math.min(cap, done + step), batch?.id)}
                                                                disabled={isActing || done >= cap}
                                                                className="min-h-12 min-w-12 px-3 rounded-xl bg-brand-50 border border-brand-200 text-brand-700 text-sm font-bold active:bg-brand-100 transition-colors disabled:opacity-40">
                                                                +{step}
                                                            </button>
                                                        ))}
                                                        <button
                                                            onClick={() => onProgress(task, Math.max(0, done - 1), batch?.id)}
                                                            disabled={isActing || done <= 0}
                                                            title="Correct the count down by one"
                                                            className="min-h-12 min-w-12 px-3 rounded-xl bg-surface-100 border border-surface-200 text-surface-500 text-sm font-bold active:bg-surface-200 transition-colors disabled:opacity-40">
                                                            −1
                                                        </button>
                                                    </div>
                                                </div>
                                            );
                                        })()}
                                        {canComplete && (order?.quantity ?? 1) === 1 && (
                                            <button
                                                onClick={() => {
                                                    navigator.vibrate?.([40, 30, 80]);
                                                    onAction(task, "complete");
                                                }}
                                                disabled={isActing}
                                                className="flex items-center justify-center gap-1.5 min-h-12 px-4 rounded-xl bg-success text-white text-sm font-bold active:bg-success-700 transition-colors disabled:opacity-50"
                                            >
                                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                                                </svg>
                                                Mark done
                                            </button>
                                        )}
                                    </div>
                                )}

                                {/* Completed time */}
                                {isDone && task.completed_at && (
                                    <span className="text-2xs text-surface-500 font-mono shrink-0">
                                        {new Date(
                                            task.completed_at
                                        ).toLocaleTimeString("en-KE", {
                                            timeStyle: "short",
                                        })}
                                    </span>
                                )}
                            </div>
                        );
                    })}
                </div>

                {/* Note / Specs shortcuts at the bottom of the card */}
                <div className="flex border-t border-line">
                    <button
                        onClick={onNoteOpen}
                        className="flex-1 flex items-center justify-center gap-1.5 min-h-12 text-xs font-semibold text-surface-500 active:bg-surface-50 transition-colors border-r border-line"
                    >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z" />
                        </svg>
                        Add note
                    </button>
                    <button
                        onClick={onSpecsOpen}
                        className="flex-1 flex items-center justify-center gap-1.5 min-h-12 text-xs font-semibold text-surface-500 active:bg-surface-50 transition-colors"
                    >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25z" />
                        </svg>
                        View specs
                    </button>
                </div>
            </div>
        </div>
    );
}

// ── Queue order group ─────────────────────────────────────────────────────────
// Collapsible group header + indented task rows for the Queue tab.

// ─── Delivery week ────────────────────────────────────────────────────────────
// Seven days of delivery commitments at a glance. A dot per job due that day;
// red = overdue work still open. Tapping a day is unnecessary — the lanes below
// already order the work; this strip exists so the tailor sees the WEEK the way
// a floor supervisor does.

function DeliveryWeekStrip({ groups }: { groups: OrderGroup[] }) {
    // Seven days from TODAY ON THE BUSINESS CALENDAR (Africa/Nairobi), not the
    // device's: a tablet left on another zone used to file an order under the
    // wrong day. Each order sits on the day `daysUntil` says it is due.
    const [by, bm, bd] = businessToday().split("-").map(Number);
    const days = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(by, bm - 1, bd + i, 12)));
    const open = groups.filter((g) => g.completedCount < g.totalCount);
    const overdue = open.filter((g) => daysUntil(g.dueDate) < 0).length;

    return (
        <div className="card px-3 py-2.5">
            <div className="flex items-center justify-between mb-2">
                <p className="text-2xs font-bold uppercase tracking-wide text-surface-500">Delivery week</p>
                {overdue > 0 && (
                    <span className="text-2xs font-bold text-danger bg-danger-light rounded-full px-2 py-0.5">
                        {overdue} overdue
                    </span>
                )}
            </div>
            <div className="grid grid-cols-7 gap-1">
                {days.map((d, i) => {
                    const due = open.filter((g) => g.dueDate && daysUntil(g.dueDate) === i);
                    const isToday = i === 0;
                    return (
                        <div key={i} className={clsx(
                            "rounded-lg py-1.5 text-center border",
                            isToday ? "border-brand-300 bg-brand-50" : "border-line bg-surface-50",
                        )}>
                            <p className="text-2xs text-surface-500 leading-none">
                                {d.toLocaleDateString("en-KE", { weekday: "short", timeZone: "UTC" })}
                            </p>
                            <p className={clsx("text-xs font-bold mt-0.5", isToday ? "text-brand-700" : "text-surface-700")}>
                                {d.getUTCDate()}
                            </p>
                            <div className="flex justify-center gap-0.5 mt-1 min-h-[6px]">
                                {due.slice(0, 3).map((g) => (
                                    <span key={g.orderId} className={clsx(
                                        "w-1.5 h-1.5 rounded-full",
                                        daysUntil(g.dueDate) < 0 ? "bg-danger" : "bg-brand-500",
                                    )} />
                                ))}
                                {due.length > 3 && <span className="text-2xs leading-none text-surface-500">+</span>}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

function QueueOrderGroup({
    group,
    focusedOrderId,
    onFocusTask,
    onQuickAction,
    isActing,
    defaultOpen,
}: {
    group: OrderGroup;
    focusedOrderId: number | null;
    onFocusTask: (task: MyTask) => void;
    onQuickAction: (task: MyTask, action: "start" | "complete" | "pause") => void;
    isActing: boolean;
    defaultOpen: boolean;
}) {
    const [open, setOpen] = useState(defaultOpen);
    const allDone = group.completedCount === group.totalCount;
    const isOverdue =
        daysUntil(group.dueDate) < 0 && !allDone;
    const isFocusedOrder = focusedOrderId === group.orderId;

    // Same measure as the Focus header: the whole order across every bench,
    // so "0/1" never reads as "nothing done" on an order half sewn by others.
    const orderProgress = (group.activeTask ?? group.tasks[0])?.production_order.progress ?? null;
    const progressPct = orderProgress
        ? orderProgress.percent
        : group.totalCount > 0
            ? (group.completedCount / group.totalCount) * 100
            : 0;

    return (
        <div
            className={clsx(
                "rounded-2xl border overflow-hidden transition-colors",
                isFocusedOrder
                    ? "border-brand-300 bg-brand-50/30"
                    : isOverdue
                    ? "border-danger/30 bg-danger-light/10"
                    : "border-surface-200 bg-white"
            )}
        >
            {/* Group header — tap to expand/collapse */}
            <button
                className="w-full flex items-center gap-3 px-3 py-3 text-left"
                onClick={() => setOpen((o) => !o)}
            >
                {/* Thumbnail */}
                {group.imageUrl ? (
                    <img
                        src={group.imageUrl}
                        alt={group.productName}
                        className="w-10 h-10 rounded-lg object-contain bg-surface-100 border border-line shrink-0"
                    />
                ) : (
                    <div className="w-10 h-10 rounded-lg bg-surface-100 flex items-center justify-center shrink-0 text-surface-500">
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
                            <path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18" />
                        </svg>
                    </div>
                )}

                <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-surface-900 truncate">
                            {group.productName}
                        </span>
                        {isFocusedOrder && (
                            <span className="text-2xs font-bold text-brand-700 bg-brand-100 px-1.5 py-0.5 rounded-full">
                                Active
                            </span>
                        )}
                        {materialShortfalls(group).length > 0 && !allDone && (
                            <span className="text-2xs font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-full"
                                title="Some materials for this job are not yet allocated">
                                ⏳ Waiting for materials
                            </span>
                        )}
                    </div>
                    <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                        <span className="font-mono text-2xs text-surface-500">
                            {group.orderNumber}
                        </span>
                        <DueBadge date={group.dueDate} />
                    </div>
                    {/* Mini progress bar */}
                    <div className="flex items-center gap-2 mt-1.5">
                        <div className="flex-1 h-1 bg-surface-100 rounded-full overflow-hidden">
                            <div
                                className={clsx(
                                    "h-full rounded-full transition-all duration-500",
                                    allDone ? "bg-success" : "bg-brand-400"
                                )}
                                style={{ width: `${progressPct}%` }}
                            />
                        </div>
                        <span className="text-2xs text-surface-500 shrink-0">
                            {orderProgress
                                ? `${orderProgress.percent}%`
                                : `${group.completedCount}/${group.totalCount}`}
                        </span>
                    </div>
                </div>

                {/* Chevron */}
                <svg
                    className={clsx(
                        "w-4 h-4 text-surface-500 shrink-0 transition-transform duration-200",
                        open ? "rotate-180" : ""
                    )}
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
            </button>

            {/* Materials this job is short of — named, with the missing amount,
                so "waiting" is a fact the tailor can chase, not a mystery. */}
            {open && materialShortfalls(group).length > 0 && !allDone && (
                <div className="border-t border-amber-100 bg-amber-50/60 px-3 py-2 space-y-1">
                    {materialShortfalls(group).map((a, i) => (
                        <div key={i} className="flex items-center justify-between text-2xs">
                            <span className="font-semibold text-amber-800">{a.material.name}</span>
                            <span className="text-amber-700 tabular-nums">
                                needs {Number(a.quantity_required).toLocaleString()} · allocated {Number(a.quantity_allocated ?? 0).toLocaleString()} {a.material.unit_of_measure}
                            </span>
                        </div>
                    ))}
                </div>
            )}

            {/* Task rows (collapsible) */}
            {open && (
                <div className="border-t border-line divide-y divide-line">
                    {group.tasks.map((task) => {
                        const isDone = task.status === "completed";
                        const isInProgress = task.status === "in_progress";
                        const isPaused = task.status === "paused";
                        const isBlocked = !!task.blocked_by_stage && !task.started_at;
                        const canStart =
                            !isBlocked &&
                            (task.status === "pending" ||
                             task.status === "paused");
                        const canComplete = task.status === "in_progress";

                        return (
                            <div
                                key={task.id}
                                className={clsx(
                                    "flex items-center gap-3 pl-6 pr-3 py-2.5 cursor-pointer transition-colors",
                                    isInProgress && "bg-brand-50/40",
                                    isDone && "opacity-50"
                                )}
                                onClick={() => onFocusTask(task)}
                            >
                                {/* Status dot */}
                                {isDone ? (
                                    <div className="w-5 h-5 rounded-full bg-success-light border border-success flex items-center justify-center shrink-0">
                                        <svg className="w-2.5 h-2.5 text-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                                        </svg>
                                    </div>
                                ) : isInProgress ? (
                                    <div className="w-5 h-5 rounded-full border-2 border-brand-500 bg-brand-50 flex items-center justify-center shrink-0">
                                        <div className="w-1.5 h-1.5 rounded-full bg-brand-500 animate-pulse" />
                                    </div>
                                ) : isPaused ? (
                                    <div className="w-5 h-5 rounded-full border-2 border-warning bg-warning-light/40 shrink-0" />
                                ) : (
                                    <div className="w-5 h-5 rounded-full border-2 border-surface-200 shrink-0" />
                                )}

                                <span
                                    className={clsx(
                                        "flex-1 text-xs",
                                        isDone
                                            ? "line-through text-surface-500"
                                            : isInProgress
                                            ? "font-semibold text-surface-800"
                                            : "text-surface-600"
                                    )}
                                >
                                    {task.stage.name}
                                </span>

                                <div
                                    className="shrink-0"
                                    onClick={(e) => e.stopPropagation()}
                                >
                                    {canStart && (
                                        <button
                                            onClick={() => {
                                                navigator.vibrate?.(40);
                                                onQuickAction(task, "start");
                                            }}
                                            disabled={isActing}
                                            className="flex items-center justify-center gap-1.5 min-h-12 px-4 rounded-xl bg-brand-500 text-white text-sm font-bold active:bg-brand-600 transition-colors disabled:opacity-50"
                                        >
                                            {task.status === "paused"
                                                ? "Resume"
                                                : "Start"}
                                        </button>
                                    )}
                                    {isInProgress && (
                                        <PauseButton
                                            disabled={isActing}
                                            onPause={() => onQuickAction(task, "pause")}
                                        />
                                    )}
                                    {/* Done only for a single garment, as on Focus: a
                                        multi-piece stage finishes itself when its last
                                        piece is counted. */}
                                    {canComplete && group.quantity === 1 && (
                                        <button
                                            onClick={() => {
                                                navigator.vibrate?.([40, 30, 80]);
                                                onQuickAction(task, "complete");
                                            }}
                                            disabled={isActing}
                                            className="flex items-center justify-center gap-1.5 min-h-12 px-4 rounded-xl bg-success text-white text-sm font-bold active:bg-success-700 transition-colors disabled:opacity-50"
                                        >
                                            Mark done
                                        </button>
                                    )}
                                    {isDone && task.completed_at && (
                                        <span className="text-2xs text-surface-500 font-mono">
                                            {new Date(
                                                task.completed_at
                                            ).toLocaleTimeString("en-KE", {
                                                timeStyle: "short",
                                            })}
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function TailorWorkspacePage() {
    const sessionScope = useAuthStore((s) => s.sessionScope);
    return <TailorWorkspaceContent key={sessionScope} />;
}

function TailorWorkspaceContent() {
    const toast = useToastStore();
    const qc = useQueryClient();
    const authToken = useAuthStore((s) => s.token);
    const sessionScope = useAuthStore((s) => s.sessionScope);

    const [activeTab, setActiveTab] = useState<TabId>("focus");
    // focusIndex now refers to an index into activeGroups (order groups)
    const [focusIndex, setFocusIndex] = useState(0);
    const [isOnline, setIsOnline] = useState(navigator.onLine);
    const [queueFilter, setQueueFilter] = useState<"active" | "all">("active");
    const [noteDrawerOpen, setNoteDrawerOpen] = useState(false);
    const [specsDrawerOpen, setSpecsDrawerOpen] = useState(false);
    const [completedTask, setCompletedTask] = useState<MyTask | null>(null);
    const [showCompletion, setShowCompletion] = useState(false);

    useEffect(() => {
        const on = () => setIsOnline(true);
        const off = () => setIsOnline(false);
        window.addEventListener("online", on);
        window.addEventListener("offline", off);
        return () => {
            window.removeEventListener("online", on);
            window.removeEventListener("offline", off);
        };
    }, []);

    // ── Data ─────────────────────────────────────────────────────────────────

    const { data: rawTasks = [], isLoading } = useQuery<MyTask[]>({
        queryKey: ["my-tasks", sessionScope, queueFilter],
        queryFn: () =>
            get<MyTask[]>(
                queueFilter === "all"
                    ? "/v1/tailor/tasks?include_completed=true"
                    : "/v1/tailor/tasks?include_order_context=true",
                sessionBound(authToken!)
            ),
        enabled: !!authToken,
        staleTime: 20_000,
        refetchInterval: 30_000,
    });

    // Groups used in the Focus tab: only orders that have at least one active task
    // Orders she still has a stage to work on. Built from ALL her tasks on
    // those orders (the server sends her finished stages with them), so the
    // checklist can read "Your stages 1/2 done" — filtering finished tasks out
    // first made every order read 0/N.
    const activeGroups = useMemo(
        () => groupTasksByOrder(rawTasks).filter((g) =>
            g.tasks.some((t) => t.status !== "completed" && t.status !== "failed")),
        [rawTasks]
    );

    // Groups used in the Queue tab: all tasks grouped
    const allGroups = useMemo(
        () => groupTasksByOrder(rawTasks),
        [rawTasks]
    );

    // An order waiting on, or sent back from, inspection holds none of her
    // open tasks — yet its outcome is hers to know. Keep it in the Active
    // queue (its own lane) instead of only under "All".
    const queueGroups = useMemo(() => {
        if (queueFilter === "all") return allGroups;
        const awaitingOutcome = allGroups.filter((g) =>
            ["qc_pending", "qc_failed"].includes(g.tasks[0]?.production_order?.status ?? "")
            && !activeGroups.some((a) => a.orderId === g.orderId));
        return [...activeGroups, ...awaitingOutcome];
    }, [queueFilter, allGroups, activeGroups]);

    const clampedFocusIndex = Math.min(
        focusIndex,
        Math.max(0, activeGroups.length - 1)
    );
    const focusedGroup = activeGroups[clampedFocusIndex] ?? null;

    // Focus follows the ORDER, not the slot (Production Cycle 10). Counting the
    // last piece finishes a stage without the "Mark done" screen, and the order
    // then leaves Focus: the index used to stay put and silently land her on
    // whatever job slid into that slot. Now: if the order only moved in the
    // ranking, keep it in focus; if her stages on it are all done, say where it
    // went and open her most urgent job.
    const focusedOrderRef = useRef<number | null>(null);
    // She moved (Next/Prev, a queue tap): remember the order she is on.
    useEffect(() => {
        focusedOrderRef.current = focusedGroup?.orderId ?? null;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [focusIndex]);
    // The list changed under her: follow the order, or move on when it is gone.
    useEffect(() => {
        const prev = focusedOrderRef.current;
        if (prev == null) {
            focusedOrderRef.current = focusedGroup?.orderId ?? null;
            return;
        }
        const now = activeGroups.findIndex((g) => g.orderId === prev);
        if (now >= 0) {
            if (now !== clampedFocusIndex) setFocusIndex(now);
            return;
        }
        const gone = allGroups.find((g) => g.orderId === prev);
        if (gone && !showCompletion) {
            const status = gone.tasks[0]?.production_order?.status;
            toast.success(status === "qc_pending"
                ? `Your stages on ${gone.orderNumber} are done — it's with Quality Control`
                : `Your stages on ${gone.orderNumber} are done`);
        }
        focusedOrderRef.current = activeGroups[0]?.orderId ?? null;
        setFocusIndex(0);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeGroups]);
    // The task to pass to Note/Specs drawers is the active task of the focused group
    const drawerTask = focusedGroup?.activeTask ?? null;

    const { containerRef, isRefreshing, pullProgress } = usePullToRefresh({
        onRefresh: async () => {
            await qc.invalidateQueries({ queryKey: ["my-tasks"] });
        },
    });

    // ── Mutation ─────────────────────────────────────────────────────────────

    const mutation = useMutation({
        mutationFn: ({
            taskId,
            action,
            token,
        }: {
            taskId: number;
            action: "start" | "complete" | "pause";
            token: string;
            scope: number;
        }) =>
            put(`/v1/tailor/tasks/${taskId}/status`, { action }, sessionBound(token)),
        onSuccess: (_, vars) => {
            if (useAuthStore.getState().sessionScope !== vars.scope || useAuthStore.getState().token !== vars.token || tokenStorage.get() !== vars.token) return;
            if (vars.action === "complete") {
                const done =
                    rawTasks.find((t) => t.id === vars.taskId) ?? null;
                if (done) setCompletedTask(done);
                setShowCompletion(true);
                navigator.vibrate?.([50, 30, 100, 30, 200]);
            } else {
                toast.success(
                    vars.action === "pause" ? "Stage paused" : "Stage started"
                );
                if (vars.action === "start") navigator.vibrate?.(40);
            }
            qc.invalidateQueries({ queryKey: ["my-tasks"] });
        },
        onError: async (e: ApiError, vars) => {
            if (e.reason === "session_changed") return;
            if (!isOnline || isNetworkFailure(e)) {
                try {
                    await enqueueOffline({
                        url: `/api/v1/tailor/tasks/${vars.taskId}/status`,
                        method: "PUT",
                        body: { action: vars.action },
                    }, vars.token);
                    if (useAuthStore.getState().sessionScope === vars.scope && useAuthStore.getState().token === vars.token && tokenStorage.get() === vars.token)
                        toast.info("You're offline – update queued and will sync when reconnected.");
                } catch {
                    if (useAuthStore.getState().sessionScope === vars.scope && useAuthStore.getState().token === vars.token && tokenStorage.get() === vars.token)
                        toast.error("Failed to queue update. Please try again.");
                }
            } else {
                if (useAuthStore.getState().sessionScope === vars.scope && useAuthStore.getState().token === vars.token && tokenStorage.get() === vars.token)
                    toast.error(e.message ?? "Something went wrong.");
            }
        },
    });

    // Piece progress: absolute cumulative count, server-validated against the
    // pipeline (ceiling: earlier stages; floor: later stages). The 422 message
    // names the colliding stage, so surface it verbatim.
    // Say it once per offline spell, not on every tap.
    const toldQueued = useRef(0);
    const pieceCounts = usePieceCounts(
        (message) => toast.error(message),
        () => {
            if (Date.now() - toldQueued.current < 60_000) return;
            toldQueued.current = Date.now();
            toast.info("You're offline – counts are saved on this device and will sync when you reconnect.");
        },
    );

    // The service worker drops an offline update the server refused and says
    // why — show it, and refresh so the card shows the true state.
    useEffect(() => {
        const sw = navigator.serviceWorker;
        if (!sw) return;
        const onMessage = (event: MessageEvent) => {
            if (event.data?.type === "task-update-refused") {
                toast.error(event.data.message);
                qc.invalidateQueries({ queryKey: ["my-tasks"] });
            }
            if (event.data?.type === "task-updates-synced") {
                toast.success(event.data.message);
                qc.invalidateQueries({ queryKey: ["my-tasks"] }).then(() => pieceCounts.clearSettled());
            }
        };
        sw.addEventListener("message", onMessage);
        // Back online: replay whatever waited, even where the browser has no
        // Background Sync to do it.
        window.addEventListener("online", requestReplay);
        requestReplay();
        return () => {
            sw.removeEventListener("message", onMessage);
            window.removeEventListener("online", requestReplay);
        };
    }, [qc, toast]);
    const handleProgress = pieceCounts.record;

    const handleAction = useCallback(
        (task: MyTask, action: "start" | "complete" | "pause") => {
            const auth = useAuthStore.getState();
            if (auth.token && auth.sessionScope === sessionScope && tokenStorage.get() === auth.token)
                mutation.mutate({ taskId: task.id, action, token: auth.token, scope: sessionScope });
        },
        [mutation, sessionScope]
    );

    // ── Navigation ────────────────────────────────────────────────────────────

    const focusGroup = (group: OrderGroup) => {
        const idx = activeGroups.findIndex(
            (g) => g.orderId === group.orderId
        );
        if (idx >= 0) {
            setFocusIndex(idx);
            setActiveTab("focus");
        }
    };

    const focusTaskFromQueue = (task: MyTask) => {
        const idx = activeGroups.findIndex(
            (g) => g.orderId === task.production_order.id
        );
        if (idx >= 0) {
            setFocusIndex(idx);
            setActiveTab("focus");
        }
    };

    const handleStartNext = (group: OrderGroup) => {
        setShowCompletion(false);
        setCompletedTask(null);
        focusGroup(group);
        // Only start what is free to start; a stage still waiting on another
        // bench just gets focused, with its padlock showing why.
        const next = group.activeTask;
        if (next && next.status !== "in_progress" && !(next.blocked_by_stage && !next.started_at)) {
            handleAction(next, "start");
        }
    };

    const handleBackToQueue = () => {
        setShowCompletion(false);
        setCompletedTask(null);
        setActiveTab("queue");
    };

    // Next group after completion: first group (excluding completed order) that
    // still has a pending/paused task
    const completedOrderId = completedTask?.production_order.id;
    // Prefer work that is free to start now — including this tailor's next
    // stage on the order just finished — over a stage still waiting.
    const startable = (g: OrderGroup) =>
        !!g.activeTask && !(g.activeTask.blocked_by_stage && !g.activeTask.started_at);
    const nextGroupAfterCompletion =
        activeGroups.find((g) => g.orderId !== completedOrderId && startable(g)) ??
        activeGroups.find((g) => g.orderId === completedOrderId && startable(g)) ??
        activeGroups.find((g) => g.orderId !== completedOrderId && g.activeTask !== null) ??
        null;

    // ── Loading ───────────────────────────────────────────────────────────────

    if (isLoading) {
        return (
            <div className="flex items-center justify-center h-64">
                <Spinner size="lg" />
            </div>
        );
    }

    // ── Render ────────────────────────────────────────────────────────────────

    return (
        <div className="flex flex-col h-full animate-fade-in">
            {/* No offline banner of its own: the app-wide one (PWAInstallBanner)
                already says changes will sync, and two stacked banners said it
                twice (Production Cycle 9). */}

            <PullRefreshIndicator
                progress={pullProgress}
                refreshing={isRefreshing}
            />

            {/* Tab bar */}
            <div className="flex border-b border-line bg-white shrink-0 px-4">
                {(["focus", "queue"] as const).map((tab) => (
                    <button
                        key={tab}
                        onClick={() => setActiveTab(tab)}
                        className={clsx(
                            "relative py-3 px-1 mr-6 text-sm font-semibold transition-colors",
                            activeTab === tab
                                ? "text-brand-700"
                                : "text-surface-500"
                        )}
                    >
                        {tab === "focus" ? "Focus" : "Queue"}
                        {tab === "queue" && activeGroups.length > 0 && (
                            <span className="ml-1.5 text-2xs font-bold bg-brand-500 text-white rounded-full px-1.5 py-0.5">
                                {activeGroups.length}
                            </span>
                        )}
                        {activeTab === tab && (
                            <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-brand-500 rounded-full" />
                        )}
                    </button>
                ))}
            </div>

            {/* Scrollable body */}
            <div
                ref={containerRef}
                className="flex-1 overflow-y-auto scroll-touch overscroll-contain"
            >
                {/* ── COMPLETION SCREEN ──────────────────────────────────── */}
                {showCompletion && completedTask && (
                    <CompletionScreen
                        completedTask={completedTask}
                        nextGroup={nextGroupAfterCompletion}
                        onStartNext={handleStartNext}
                        onBackToQueue={handleBackToQueue}
                    />
                )}

                {/* ── FOCUS TAB ─────────────────────────────────────────── */}
                {/* One job at a time reads best as a workbench card, not a
                    banner: on a landscape tablet (Tab S9 Ultra ≈ 1480px) the card
                    stretched so far that each measurement's value sat a hand-span
                    from its name. Capped and centred; phones are unaffected. */}
                {!showCompletion && activeTab === "focus" && (
                    <div className="p-4 space-y-4 w-full max-w-3xl mx-auto">
                        {focusedGroup ? (
                            <>
                                {/* Order position indicator */}
                                {activeGroups.length > 1 && (
                                    <div className="flex items-center justify-between">
                                        <p className="text-xs text-surface-500">
                                            Order {clampedFocusIndex + 1} of{" "}
                                            {activeGroups.length}
                                        </p>
                                        <div className="flex items-center gap-1">
                                            {activeGroups.map((g, i) => (
                                                <button
                                                    key={g.orderId}
                                                    onClick={() =>
                                                        setFocusIndex(i)
                                                    }
                                                    aria-label={`Order ${i + 1}`}
                                                    // A 44px-tall hit area around a small dot.
                                                    style={{
                                                        padding: "18px 6px",
                                                        margin: "-12px 0",
                                                        background: "none",
                                                        border: "none",
                                                        cursor: "pointer",
                                                    }}
                                                >
                                                    <span
                                                        style={{
                                                            display: "block",
                                                            borderRadius:
                                                                "9999px",
                                                            transition:
                                                                "all 0.15s",
                                                            width:
                                                                i ===
                                                                clampedFocusIndex
                                                                    ? "10px"
                                                                    : "4px",
                                                            height: "4px",
                                                            background:
                                                                i ===
                                                                clampedFocusIndex
                                                                    ? "#818cf8"
                                                                    : "#e7eae6",
                                                        }}
                                                    />
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {/* Focus card (order + stage checklist) */}
                                <FocusCard
                                    group={focusedGroup}
                                    onAction={handleAction}
                                    onProgress={handleProgress}
                                    countOf={pieceCounts.shown}
                                    isActing={mutation.isPending}
                                    onNoteOpen={() => setNoteDrawerOpen(true)}
                                    onSpecsOpen={() =>
                                        setSpecsDrawerOpen(true)
                                    }
                                />

                                {/* Prev / Next order navigation */}
                                {activeGroups.length > 1 && (
                                    <div className="flex items-center justify-between pt-1">
                                        <button
                                            onClick={() =>
                                                setFocusIndex((i) =>
                                                    Math.max(i - 1, 0)
                                                )
                                            }
                                            disabled={
                                                clampedFocusIndex === 0
                                            }
                                            className="flex items-center gap-1.5 text-sm text-surface-500 font-medium disabled:opacity-30 tap-target"
                                        >
                                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                                            </svg>
                                            Prev order
                                        </button>
                                        <button
                                            onClick={() =>
                                                setFocusIndex((i) =>
                                                    Math.min(
                                                        i + 1,
                                                        activeGroups.length - 1
                                                    )
                                                )
                                            }
                                            disabled={
                                                clampedFocusIndex >=
                                                activeGroups.length - 1
                                            }
                                            className="flex items-center gap-1.5 text-sm text-surface-500 font-medium disabled:opacity-30 tap-target"
                                        >
                                            Next order
                                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                                            </svg>
                                        </button>
                                    </div>
                                )}
                            </>
                        ) : (
                            <div className="flex flex-col items-center justify-center py-24 text-surface-500">
                                <div className="w-16 h-16 rounded-2xl bg-surface-100 flex items-center justify-center mb-4">
                                    <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18" />
                                    </svg>
                                </div>
                                <p className="text-sm font-medium text-surface-600">
                                    No active tasks
                                </p>
                                <p className="text-xs mt-1">
                                    Pull down to refresh
                                </p>
                            </div>
                        )}
                    </div>
                )}

                {/* ── QUEUE TAB ─────────────────────────────────────────── */}
                {!showCompletion && activeTab === "queue" && (
                    <div className="p-4 space-y-3">
                        <div className="flex items-center justify-between">
                            <div>
                                <h1 className="page-title">My tasks</h1>
                                <p className="page-subtitle">
                                    {activeGroups.length > 0
                                        ? `${activeGroups.length} order${activeGroups.length > 1 ? "s" : ""} · ${rawTasks.filter((t) => t.status !== "completed").length} tasks`
                                        : "No active tasks"}
                                </p>
                            </div>
                            <div className="flex gap-1 bg-surface-100 p-1 rounded-xl">
                                {(["active", "all"] as const).map((k) => (
                                    <button
                                        key={k}
                                        onClick={() => setQueueFilter(k)}
                                        className={clsx(
                                            "px-3 py-1.5 rounded-lg text-xs font-semibold transition-all tap-target",
                                            queueFilter === k
                                                ? "bg-white text-surface-900 shadow-sm"
                                                : "text-surface-500"
                                        )}
                                    >
                                        {k === "active" ? "Active" : "All"}
                                    </button>
                                ))}
                            </div>
                        </div>

                        {queueGroups.length === 0 ? (
                            <div className="card flex flex-col items-center justify-center py-16 text-surface-500">
                                <p className="text-sm font-medium">
                                    {queueFilter === "active"
                                        ? "No active tasks right now"
                                        : "No tasks assigned yet"}
                                </p>
                                <p className="text-xs mt-1">
                                    Pull down to refresh
                                </p>
                            </div>
                        ) : (
                            <div className="space-y-4 pb-safe">
                                {/* Delivery week — the next 7 days of due dates.
                                    A tailor plans around deliveries, not lists. */}
                                <DeliveryWeekStrip groups={queueGroups} />

                                {WORKFLOW_SECTIONS.map((section) => {
                                    const inLane = queueGroups.filter((g) => workflowStateOf(g) === section.id);
                                    if (!inLane.length) return null;
                                    return (
                                        <div key={section.id}>
                                            <div className="flex items-baseline gap-2 mb-2 px-0.5">
                                                <span className={clsx("text-2xs font-bold uppercase tracking-wide px-2 py-0.5 rounded-full border", section.tone)}>
                                                    {section.label} · {inLane.length}
                                                </span>
                                                {section.hint && <span className="text-2xs text-surface-500">{section.hint}</span>}
                                            </div>
                                            <div className="space-y-3">
                                                {inLane.map((group, i) => (
                                                    <QueueOrderGroup
                                                        key={group.orderId}
                                                        group={group}
                                                        focusedOrderId={focusedGroup?.orderId ?? null}
                                                        onFocusTask={focusTaskFromQueue}
                                                        onQuickAction={handleAction}
                                                        isActing={mutation.isPending}
                                                        defaultOpen={section.id === "in_progress" || (section.id === "ready" && i === 0)}
                                                    />
                                                ))}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* ── Right drawers ──────────────────────────────────────────── */}
            {drawerTask && (
                <>
                    <NoteDrawer
                        task={drawerTask}
                        open={noteDrawerOpen}
                        onClose={() => setNoteDrawerOpen(false)}
                        onSaved={() =>
                            qc.invalidateQueries({ queryKey: ["my-tasks"] })
                        }
                    />
                    <SpecsDrawer
                        task={drawerTask}
                        open={specsDrawerOpen}
                        onClose={() => setSpecsDrawerOpen(false)}
                    />
                </>
            )}
        </div>
    );
}
