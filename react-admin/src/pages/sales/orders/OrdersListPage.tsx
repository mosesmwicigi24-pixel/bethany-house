import { useState, useCallback, useEffect, useRef, Fragment } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import { ordersApi } from "@/api/orders";
import type { Order, OrderStatus, OrderFilters } from "@/api/orders";
import { useToastStore } from "@/store/toast.store";
import { useTableState } from "@/hooks/useTableState";
import { Spinner } from "@/components/ui/Spinner";
import type { ApiError } from "@/types";
import { groupRowsByDate } from "@/lib/dateGrouping";
import { usePermissions } from "@/hooks/usePermissions";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { SearchAllSalesLink } from "@/components/orders/SearchAllSalesLink";
import {
    STATUS_CONFIG,
    OrderTable,
    OrderGroupHeader,
    OrderRow,
    OrderRowSkeleton,
    OrderCard,
    OrderCardSkeleton,
} from "@/components/orders/OrderRow";

// ── Stage menu ────────────────────────────────────────────────────────────────
// Moving an order along its life used to mean opening it, finding Update
// Status, choosing from a dropdown and saving — four steps per order, which is
// unworkable against a backlog of a hundred unconfirmed carts. This is the same
// action, one click from the list.
//
// The options offered are only the LEGAL ones. This table mirrors
// OrderStatusMachine::TRANSITIONS on the server; the server remains the
// authority and rejects anything illegal regardless, so the mirror exists to
// avoid offering a person a button that can only fail — not to enforce.
const TRANSITIONS: Record<string, string[]> = {
    pending:    ["processing", "confirmed", "shipped", "delivered", "completed", "cancelled"],
    processing: ["confirmed", "shipped", "delivered", "completed", "cancelled"],
    confirmed:  ["processing", "shipped", "delivered", "completed", "cancelled"],
    shipped:    ["delivered", "completed", "cancelled"],
    delivered:  ["completed", "refunded"],
    completed:  ["refunded"],
    cancelled:  [],
    refunded:   [],
};

/** The three stages, in the order an order lives through them. */
const STAGE_ACTIONS: { to: OrderStatus; label: string; hint: string; tone?: string }[] = [
    { to: "confirmed"  as OrderStatus, label: "Confirm",         hint: "Accept the order — it counts as sales from now on" },
    { to: "processing" as OrderStatus, label: "Mark processed",  hint: "Being worked on" },
    { to: "completed"  as OrderStatus, label: "Mark completed",  hint: "Done and fully paid" },
];

function StageMenu({ order, onDone }: { order: Order; onDone: () => void }) {
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    const toast = useToastStore();
    const { can } = usePermissions();

    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener("mousedown", handler);
        return () => document.removeEventListener("mousedown", handler);
    }, []);

    if (!can("orders.edit")) return null;

    const allowed = TRANSITIONS[order.status] ?? [];
    const stages  = STAGE_ACTIONS.filter(a => allowed.includes(a.to));
    const canCancel = allowed.includes("cancelled") && can("orders.cancel");

    // A completed order has nowhere left to go; an empty menu is worse than none.
    if (!stages.length && !canCancel) return null;

    const move = async (to: OrderStatus, label: string) => {
        setBusy(true);
        try {
            await ordersApi.updateStatus(order.id, { status: to });
            toast.success(`${order.order_number} — ${label.toLowerCase()}`);
            onDone();
        } catch (e) {
            // The server's guards carry the reason (unpaid balance, production
            // still open, payment awaiting approval). Surfacing its message
            // verbatim tells the user what to do; a generic failure does not.
            toast.error((e as ApiError).message ?? "Could not update the order");
        } finally {
            setBusy(false);
            setOpen(false);
        }
    };

    return (
        <div className="relative" ref={ref} onClick={(e) => e.stopPropagation()}>
            <button
                onClick={() => setOpen(v => !v)}
                disabled={busy}
                aria-label="Order stage"
                title="Move this order along"
                className={clsx(
                    "w-7 h-7 rounded-md flex items-center justify-center transition-colors",
                    "text-surface-400 hover:text-surface-700 hover:bg-surface-100",
                    open && "bg-surface-100 text-surface-700",
                    busy && "opacity-50",
                )}
            >
                <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                    <circle cx="10" cy="4" r="1.5" /><circle cx="10" cy="10" r="1.5" /><circle cx="10" cy="16" r="1.5" />
                </svg>
            </button>

            {open && (
                <div className="absolute right-0 top-full mt-1 z-50 w-56 bg-white rounded-lg shadow-lg border border-surface-200 py-1">
                    <p className="px-3 py-1.5 text-2xs font-semibold uppercase tracking-wide text-surface-400">
                        Move to
                    </p>
                    {stages.map(a => (
                        <button
                            key={a.to}
                            onClick={() => move(a.to, a.label)}
                            className="w-full px-3 py-1.5 text-left hover:bg-surface-50"
                        >
                            <span className="block text-xs font-medium text-surface-700">{a.label}</span>
                            <span className="block text-2xs text-surface-400">{a.hint}</span>
                        </button>
                    ))}
                    {canCancel && (
                        <>
                            <div className="my-1 border-t border-surface-100" />
                            <button
                                onClick={() => move("cancelled" as OrderStatus, "Cancelled")}
                                className="w-full px-3 py-1.5 text-left text-xs font-medium text-danger hover:bg-danger-light"
                            >
                                Cancel order
                            </button>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}

// ── Payment link button ───────────────────────────────────────────────────────

function PaymentLinkButton({ order }: { order: Order }) {
    const toast = useToastStore();
    const [loading, setLoading] = useState(false);
    const [link, setLink]       = useState<string | null>(null);

    const unpaidStatuses: string[] = ["pending", "deposit", "partial", "failed"];
    const isUnpaid = unpaidStatuses.includes(order.payment_status);
    // A dead order is not payable (owner, 2026-10-26) — the API refuses the link too.
    const isDead = ["cancelled", "voided", "refunded"].includes(order.status);
    if (!isUnpaid || isDead) return null;

    const handleClick = async (e: React.MouseEvent) => {
        e.stopPropagation();
        if (link) {
            await navigator.clipboard.writeText(link).catch(() => {});
            toast.success("Copied!");
            return;
        }
        setLoading(true);
        try {
            const res = await ordersApi.getPaymentLink(order.id);
            const url = res.payment_url ?? res.url;
            setLink(url);
            await navigator.clipboard.writeText(url).catch(() => {});
            toast.success("Payment link copied to clipboard!");
        } catch (e: any) {
            toast.error(e.message ?? "Could not generate payment link");
        } finally {
            setLoading(false);
        }
    };

    return (
        <button
            onClick={handleClick}
            disabled={loading}
            title={link ? "Click to copy again" : "Generate & copy payment link"}
            className={clsx(
                "inline-flex items-center justify-center w-7 h-7 rounded-lg border transition-all",
                link
                    ? "border-info-300 bg-info-50 text-info-600 hover:bg-info-100"
                    : "border-surface-200 bg-white text-surface-400 hover:border-brand-300 hover:text-brand-600"
            )}
        >
            {loading
                ? <Spinner size="xs" />
                : link
                    ? <svg className="w-3.5 h-3.5"
                    aria-label="Copy" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
                    : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"/></svg>
            }
        </button>
    );
}

// ── Stat card ─────────────────────────────────────────────────────────────────

function StatCard({ label, value, sub, color }: { label: string; value: string | number; sub?: string; color?: string }) {
    return (
        <div className="card card-body flex flex-col gap-1">
            <p className="text-xs text-surface-500">{label}</p>
            <p className={clsx("text-xl font-bold", color ?? "text-surface-900")}>{value}</p>
            {sub && <p className="text-2xs text-surface-400">{sub}</p>}
        </div>
    );
}

// ── Filters bar ───────────────────────────────────────────────────────────────

interface FiltersBarProps {
    filters: OrderFilters;
    onChange: (key: keyof OrderFilters, value: string) => void;
    onClear: () => void;
    /** Hide the channel dropdown when the whole page is already scoped to one. */
    hideChannel?: boolean;
}

function FiltersBar({ filters, onChange, onClear, hideChannel }: FiltersBarProps) {
    const hasFilters = !!(filters.search || filters.status || filters.channel || filters.start_date || filters.end_date);

    return (
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="block flex-1 min-w-[220px]">
                <span className="mb-1 block text-xs font-semibold text-surface-600">Find a sale</span>
                <input
                    type="search"
                    autoComplete="off"
                    placeholder="Order, receipt, invoice, quote, customer…"
                    value={filters.search ?? ""}
                    onChange={(e) => onChange("search", e.target.value)}
                    className="input w-full"
                />
            </label>
            <label className="block min-w-[150px]">
                <span className="mb-1 block text-xs font-semibold text-surface-600">Status</span>
            <select
                value={filters.status ?? ""}
                onChange={(e) => onChange("status", e.target.value)}
                className="input w-full"
            >
                <option value="">All statuses</option>
                {Object.entries(STATUS_CONFIG).map(([k, v]) => (
                    <option key={k} value={k}>{v.label}</option>
                ))}
            </select>
            </label>
            {!hideChannel && (
                <label className="block min-w-[130px]">
                    <span className="mb-1 block text-xs font-semibold text-surface-600">Channel</span>
                <select
                    value={filters.channel ?? ""}
                    onChange={(e) => onChange("channel", e.target.value)}
                    className="input w-full"
                >
                    <option value="">All channels</option>
                    <option value="online">Online</option>
                    <option value="pos">POS</option>
                </select>
                </label>
            )}
            <label className="block min-w-[150px]">
            <span className="mb-1 block text-xs font-semibold text-surface-600">Order date from</span>
            <input
                type="date"
                value={filters.start_date ?? ""}
                onChange={(e) => onChange("start_date", e.target.value)}
                max={filters.end_date || undefined}
                className="input w-full"
            />
            </label>
            <label className="block min-w-[150px]">
            <span className="mb-1 block text-xs font-semibold text-surface-600">Order date to</span>
            <input
                type="date"
                value={filters.end_date ?? ""}
                onChange={(e) => onChange("end_date", e.target.value)}
                min={filters.start_date || undefined}
                className="input w-full"
            />
            </label>
            {hasFilters && (
                <button onClick={onClear} className="btn-ghost btn-sm text-danger">
                    Clear filters
                </button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-surface-500">Search by number, name, email, phone or payment reference. Results respect your access, the selected channel and order dates.</p><SearchAllSalesLink search={filters.search} /></div>
        </div>
    );
}

// ── Main page ─────────────────────────────────────────────────────────────────

type SalesChannel = "till" | "web" | "chat" | "quoted";

const CHANNEL_TITLES: Record<SalesChannel, { title: string; subtitle: string }> = {
    till:   { title: "Till Sales",   subtitle: "walk-in sales paid at the counter" },
    web:    { title: "Web Orders",   subtitle: "self-service orders from the website" },
    chat:   { title: "Chat Orders",  subtitle: "orders sold in conversation — WhatsApp, Messenger, Instagram" },
    quoted: { title: "Quoted Sales", subtitle: "quotation → invoice → payable order" },
};

export default function OrdersPage({ channel }: { channel?: SalesChannel } = {}) {
    const qc         = useQueryClient();
    const _ts = useTableState();
    const page = _ts.state.page;
    const setPage = _ts.setPage;

    // After a stage change, refresh this list AND the figures that depend on it.
    // Confirming an order moves money from pipeline into recognised sales, so a
    // stale sales report or pipeline queue would contradict what the user just
    // did on screen.
    const refetchAfterStageChange = useCallback(() => {
        qc.invalidateQueries({ queryKey: ["orders"] });
        qc.invalidateQueries({ queryKey: ["order-pipeline"] });
        qc.invalidateQueries({ queryKey: ["report-sales-ledger"] });
    }, [qc]);

    // A channel-scoped view (POS / Online / WhatsApp Orders) locks sales_channel.
    const baseFilters = useCallback((): OrderFilters => ({
        sort_by: "created_at",
        sort_order: "desc",
        per_page: 25,
        ...(channel ? { sales_channel: channel } : {}),
    }), [channel]);

    const [filters, setFilters] = useState<OrderFilters>(baseFilters);
    const debouncedSearch = useDebouncedValue((filters.search ?? "").trim());
    const invalidRange = !!(filters.start_date && filters.end_date && filters.start_date > filters.end_date);
    const queryFilters = { ...filters, search: debouncedSearch || undefined };

    // Re-scope when navigating between channel views (component instance reused).
    useEffect(() => { setFilters(baseFilters()); setPage(1); }, [channel, baseFilters, setPage]);

    const updateFilter = useCallback((key: keyof OrderFilters, value: string) => {
        setFilters((prev) => ({ ...prev, [key]: value || undefined }));
        setPage(1);
    }, [setPage]);

    const clearFilters = useCallback(() => {
        setFilters(baseFilters());
        setPage(1);
    }, [setPage, baseFilters]);

    const { data, isLoading, isFetching, isPlaceholderData, isError, refetch } = useQuery({
        queryKey: ["orders", queryFilters, page],
        queryFn:  () => ordersApi.list({ ...queryFilters, page }),
        enabled: !invalidRange,
        placeholderData: (prev) => prev,
    });

    const orders = data?.data ?? [];
    const meta   = data?.meta;
    const stats  = data?.stats;
    const loadingResults = isLoading || isPlaceholderData || (filters.search ?? "").trim() !== debouncedSearch;

    // Group the current page of rows by created_at. Pagination, sort, and
    // filters are untouched - this only re-partitions the rows already fetched.
    const orderGroups = groupRowsByDate(orders, (order) => order.created_at);

    const fmt = (n: number | null | undefined) =>
        (n ?? 0).toLocaleString("en-KE", { minimumFractionDigits: 2 });

    return (
        <div className="flex flex-col gap-5 animate-fade-in">
            {/* ── Header ──────────────────────────────────────────────────── */}
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                    <h1 className="page-title">{channel ? CHANNEL_TITLES[channel].title : "Orders"}</h1>
                    <p className="page-subtitle">
                        {meta && !loadingResults && !isError && !invalidRange ? `${meta.total.toLocaleString()} ${channel ? CHANNEL_TITLES[channel].subtitle : "orders"}` : ""}
                        {(isFetching || loadingResults) && !invalidRange && (
                            <span role="status" className="ml-2 text-brand-500 text-xs">Updating results…</span>
                        )}
                    </p>
                </div>
                <button
                    onClick={() => {/* export */}}
                    className="btn-secondary btn-sm gap-1.5"
                >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                    </svg>
                    Export CSV
                </button>
            </div>

            {/* ── KPI stats ───────────────────────────────────────────────── */}
            {stats && !loadingResults && !isError && !invalidRange && (
                <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-3">
                    <StatCard label="Total Orders"     value={stats.total_orders.toLocaleString()}                          />
                    <StatCard label="Total Revenue (KES at reporting rate)" value={`KES ${fmt(stats.total_revenue)}`}  color="text-brand-600"    />
                    <StatCard label="Today's Orders"   value={stats.today_orders}                  sub={`KES ${fmt(stats.today_revenue)} at reporting rate`} />
                    <StatCard label="Avg. Order Value (KES)" value={`KES ${fmt(stats.avg_order_value)}`}                          />
                    <StatCard label="Pending Payment"  value={stats.pending_count}                 color="text-warning"      />
                    <StatCard label="Processing"       value={stats.processing_count}              color="text-brand-600"   />
                    <StatCard label="Cancelled"        value={stats.cancelled_count}               color="text-danger"      />
                </div>
            )}

            {/* ── Filters ─────────────────────────────────────────────────── */}
            <div className="card card-body">
                <FiltersBar filters={filters} onChange={updateFilter} onClear={clearFilters} hideChannel={!!channel} />
                {invalidRange && <p role="alert" className="mt-3 text-sm text-danger">The start date must be on or before the end date.</p>}
            </div>

            {/* ── Phone, tablet, small laptop: a card list ───────────────────
                Below xl the content area is 450–700px once the sidebar is open,
                and a table there scrolls sideways — the reference app never
                puts a table there. From xl the table below takes over. Same rows, same
                grouping, same destination on tap; both are the shared
                components/orders/OrderRow so the four Sales pages agree. */}
            <div className="xl:hidden">
                {invalidRange ? null : loadingResults ? (
                    <OrderCardSkeleton />
                ) : isError ? (
                    <div role="alert" className="card card-body text-center text-sm text-danger">Could not load sales. <button type="button" className="underline" onClick={() => void refetch()}>Try again</button></div>
                ) : orders.length === 0 ? (
                    <div className="card card-body text-center text-surface-500 text-sm py-12">
                        No orders match this search and its channel, date or status filters.
                    </div>
                ) : (
                    <div className="space-y-4">
                        {orderGroups.map((group) => (
                            <div key={group.key}>
                                <p className="px-1 pb-1.5 text-2xs font-bold uppercase tracking-wider text-surface-500">
                                    {group.label}
                                </p>
                                <div className="card divide-y divide-line overflow-hidden">
                                    {group.items.map((order) => (
                                        <OrderCard key={order.id} order={order} />
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* ── Table (xl and up) ───────────────────────────────────────── */}
            <div className="card overflow-hidden">
                <div className="hidden xl:block">
                {invalidRange ? null : isError && !loadingResults ? (
                    <div role="alert" className="py-12 text-center text-sm text-danger">Could not load sales. <button type="button" className="underline" onClick={() => void refetch()}>Try again</button></div>
                ) : !loadingResults && orders.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-48 gap-3 text-surface-400">
                        <svg className="w-12 h-12" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={0.8}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z" />
                        </svg>
                        <p className="text-sm">No orders match this search and its channel, date or status filters.</p>
                    </div>
                ) : (
                    // A grid with explicit tracks, not an auto-layout table —
                    // see components/orders/OrderRow for why (and the widths).
                    <OrderTable busy={loadingResults}>
                        {loadingResults ? (
                            <OrderRowSkeleton />
                        ) : orderGroups.map((group) => (
                            <Fragment key={group.key}>
                                <OrderGroupHeader label={group.label} />
                                {group.items.map((order) => (
                                    <OrderRow
                                        key={order.id}
                                        order={order}
                                        actions={
                                            <>
                                                <PaymentLinkButton order={order} />
                                                <StageMenu order={order} onDone={refetchAfterStageChange} />
                                            </>
                                        }
                                    />
                                ))}
                            </Fragment>
                        ))}
                    </OrderTable>
                )}
                </div>

                {/* Pagination — shared by both layouts. Below xl the table above
                    it is display:none, so the divider would be a hairline with
                    nothing above it; drop it there. */}
                {!invalidRange && !isError && !loadingResults && meta && meta.last_page > 1 && (
                    <div className="px-4 py-3 border-t max-xl:border-t-0 border-line flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="text-xs text-surface-500">
                            Page {meta.current_page} of {meta.last_page} · {meta.total.toLocaleString()} orders
                        </p>
                        <div className="flex gap-1">
                            <button
                                onClick={() => setPage(Math.max(1, page - 1))}
                                disabled={page <= 1}
                                className="btn-secondary btn-sm"
                            >
                                ← Prev
                            </button>
                            {Array.from({ length: Math.min(5, meta.last_page) }, (_, i) => {
                                const pg = Math.max(1, Math.min(meta.last_page - 4, page - 2)) + i;
                                return (
                                    <button
                                        key={pg}
                                        onClick={() => setPage(pg)}
                                        className={clsx(
                                            "btn btn-sm w-8 h-8 p-0",
                                            pg === page ? "btn-primary" : "btn-secondary",
                                        )}
                                    >
                                        {pg}
                                    </button>
                                );
                            })}
                            <button
                                onClick={() => setPage(Math.min(meta.last_page, page + 1))}
                                disabled={page >= meta.last_page}
                                className="btn-secondary btn-sm"
                            >
                                Next →
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
