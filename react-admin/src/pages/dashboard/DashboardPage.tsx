import { canOpenQuickAction } from "./quickActionAccess";
import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, Link } from "react-router-dom";
import {
    BarChart, Bar, XAxis, YAxis, ReferenceLine, Tooltip, ResponsiveContainer,
    Cell, PieChart, Pie,
} from "recharts";
import { get } from "@/api/client";
import { reportsApi } from "@/api/reports";
import { useAuthStore } from "@/store/auth.store";
import { usePermissions } from "@/hooks/usePermissions";
import { useIsFloorWorker } from "@/hooks/useHomePath";
import { dueInfo, DUE_TONE_CLS } from "@/components/production/productionUi";
import { PeopleDayBlock } from "@/components/people/PeopleDayBlock";
import dashboardPlant from "@/assets/dashboard-plant.png";
import { clsx } from "clsx";

// ── Types ─────────────────────────────────────────────────────────────────────

interface DashboardStats {
    /** The server's verdict (4D): no business counts for this account. */
    platform_only?: boolean;
    total_users?: number;
    active_users?: number;
    staff_users?: number;
    customers?: number;
    total_orders?: number;
    pending_orders?: number;
    today_orders?: number;
    today_sales?: number;
    /** Step 4: the money rules — every figure on the Nairobi business date. */
    business_date?: string;
    carts_waiting?: number;
    in_progress_orders?: number;
    today_sales_by_currency?: { currency_code: string; orders: number; amount: number; amount_kes: number | null }[];
    today_sales_basis?: string;
    today_collected?: number;
    cash_today?: {
        kes_total: number;
        unconverted: string[];
        by_currency: { currency_code: string; payments: number; amount: number; amount_kes: number | null }[];
    };
    open_pos?: { count: number; kes_value: number };
    total_products?: number;
    low_stock_products?: number;
    pending_payment_approvals?: number;
    shipments_in_transit?: number;
    shipments_pending_dispatch?: number;
    production_draft?: number;
    production_queue?: number;
    production_in_progress?: number;
    production_qc_pending?: number;
    production_overdue?: number;
    unread_notifications?: number;
}

interface TailorHomeTask {
    id: number;
    status?: string | null;
    blocked_by_stage?: string | null;
    stage?: { name?: string | null } | null;
    production_order?: {
        due_date?: string | null;
        status?: string | null;
        order_number?: string | null;
        product?: { translations?: { name?: string | null }[] | null } | null;
    } | null;
}

interface SalesSummaryResponse {
    summary?: Record<string, unknown>;
    daily_breakdown?: Array<{ date: string; revenue: number; orders: number }>;
}

interface DashboardAlert {
    type: "warning" | "danger" | "info";
    icon: string;
    message: string;
    action_url: string;
    action_label: string;
}

interface ActivityItem {
    type: string;
    description: string;
    user: string;
    time: string;
}

// ── Alert icon SVGs ───────────────────────────────────────────────────────────

const AlertIconSvg = ({ name }: { name: string }) => {
    const id = useId();
    const cls = "w-7 h-7 shrink-0";
    if (name === "payment") return <svg aria-hidden="true" className={cls} fill="none" viewBox="0 0 32 32" stroke="#70451f" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
        <defs><linearGradient id={`${id}-note`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#fff7e4"/><stop offset="1" stopColor="#d49b60"/></linearGradient><linearGradient id={`${id}-coin`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#ffe8a5"/><stop offset="1" stopColor="#c98a26"/></linearGradient></defs>
        <ellipse cx="16" cy="27.5" rx="13" ry="2" fill="#70451f" fillOpacity=".12" stroke="none"/><rect x="2.5" y="11" width="20" height="11" rx="1.7" fill="#bf8552"/><rect x="3.5" y="8.5" width="20" height="11" rx="1.7" fill={`url(#${id}-note)`}/><path d="M6.5 11.5h2M18.5 16.5h2"/><circle cx="13.5" cy="14" r="3" fill="#fff5dc"/><ellipse cx="23.5" cy="23" rx="5" ry="2.5" fill="#b97922"/><path d="M18.5 20.5V23c0 1.4 2.2 2.5 5 2.5s5-1.1 5-2.5v-2.5" fill="#d99b30"/><ellipse cx="23.5" cy="20.5" rx="5" ry="2.5" fill={`url(#${id}-coin)`}/>
    </svg>;
    if (name === "production") return <svg aria-hidden="true" className={cls} fill="none" viewBox="0 0 32 32" stroke="#8f3e24" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
        <defs><linearGradient id={`${id}-calendar`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#fff6ed"/><stop offset="1" stopColor="#e7b59a"/></linearGradient><linearGradient id={`${id}-clock`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#fffdf5"/><stop offset="1" stopColor="#edc59e"/></linearGradient></defs>
        <ellipse cx="16" cy="28" rx="12" ry="1.8" fill="#6f3623" fillOpacity=".12" stroke="none"/><rect x="3" y="5" width="20" height="20" rx="2.5" fill={`url(#${id}-calendar)`}/><path d="M3 11h20"/><path d="M7 3v5M18 3v5" strokeWidth="2"/><path d="M7 15h3M13 15h3M7 19h3" stroke="#ad7158"/><circle cx="23" cy="22" r="6.4" fill={`url(#${id}-clock)`} strokeWidth="1.5"/><path d="M23 18.5v3.8l2.5 1.4" strokeWidth="1.5"/>
    </svg>;
    if (name === "stock") return <svg aria-hidden="true" className={cls} fill="none" viewBox="0 0 32 32" stroke="#82521f" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
        <defs><linearGradient id={`${id}-box`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#ffe9b6"/><stop offset="1" stopColor="#d99a4b"/></linearGradient></defs>
        <ellipse cx="16" cy="28" rx="12" ry="2" fill="#70451f" fillOpacity=".13" stroke="none"/><path d="M3.5 11 15 6l12 5-12 5.5L3.5 11Z" fill="#f8d79d"/><path d="M3.5 11v11L15 27V16.5L3.5 11Z" fill={`url(#${id}-box)`}/><path d="M27 11v11l-12 5V16.5L27 11Z" fill="#c88839"/><path d="m9.5 8.4 12 5M14 7l11.5 5" stroke="#fff1c9" strokeWidth="2"/><circle cx="25" cy="24" r="4.5" fill="#fff7e2"/><path d="M25 21.8v2.8M25 26h.01" strokeWidth="1.6"/>
    </svg>;
    if (name === "shipment")   return <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><rect x="1" y="3" width="15" height="13" rx="1"/><path d="M16 8h4l3 5v4h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>;
    return <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>;
};

// ── Alert bar ─────────────────────────────────────────────────────────────────

const alertIdentity = (a: DashboardAlert) => JSON.stringify([a.type, a.icon, a.action_url]);

function AlertBar({ alerts }: { alerts: DashboardAlert[] }) {
    const navigate = useNavigate();
    const [activeAlert, setActiveAlert] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const previousDanger = useRef<Set<string> | null>(null);
    const id = useId();
    useEffect(() => {
        const current = new Set(alerts.filter((a) => a.type === "danger").map(alertIdentity));
        const added = previousDanger.current === null ? undefined : alerts.find((a) => a.type === "danger" && !previousDanger.current?.has(alertIdentity(a)));
        setAnnouncement(added ? `New urgent alert: ${added.message}` : "");
        previousDanger.current = current;
    }, [alerts]);
    if (!alerts.length) return null;
    const alertKey = (a: DashboardAlert) => {
        const identity = alertIdentity(a);
        return alerts.filter((other) => alertIdentity(other) === identity).length > 1 ? JSON.stringify([identity, a.message]) : identity;
    };
    const selectedMatch = activeAlert === null ? -1 : alerts.findIndex((a) => alertKey(a) === activeAlert);
    const urgentIndex = alerts.findIndex((a) => a.type === "danger");
    const selectedIndex = selectedMatch >= 0 ? selectedMatch : urgentIndex >= 0 ? urgentIndex : 0;
    const alertLabel = (alert: DashboardAlert, index: number) => ({ payment: "Payments", production: "Production", stock: "Stock", shipment: "Shipments" } as Record<string, string>)[alert.icon] ?? `Alert ${index + 1}`;
    const alertCard = (a: DashboardAlert) => (
        <div className={clsx(
            "flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-sm shadow-sm",
            a.type === "danger"  ? "bg-danger-light text-danger border border-danger/20"  :
            a.type === "warning" ? "bg-warning-light text-warning-dark border border-warning/20" :
                                  "bg-info-light text-info border border-info/20",
        )}>
            <span className="flex min-w-[10rem] flex-1 items-center gap-3 font-medium">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-white to-white/60 shadow-sm ring-1 ring-white/60" aria-hidden="true"><AlertIconSvg name={a.icon} /></span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{a.message}</span>
            </span>
            <button type="button" onClick={() => navigate(a.action_url)}
                className="ml-auto shrink-0 whitespace-nowrap text-xs font-semibold underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4">
                {a.action_label} →
            </button>
        </div>
    );
    return (
        <div role="region" aria-label="Items needing attention">
            <span className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</span>
            <div className="md:hidden space-y-2">
                {alerts.length > 1 && <div role="tablist" aria-label="Choose an alert" className="flex gap-2 overflow-x-auto pb-1">
                    {alerts.map((a, i) => {
                        const count = a.message.match(/^\s*(\d[\d,]*)\b/)?.[1];
                        const selected = i === selectedIndex;
                        return <button key={i} type="button" role="tab" id={`${id}-alert-tab-${i}`} aria-controls={`${id}-alert-panel-${i}`} aria-selected={selected}
                            aria-label={`${a.type === "danger" ? "Urgent: " : ""}${a.message}`} tabIndex={selected ? 0 : -1}
                            onClick={() => setActiveAlert(alertKey(a))} onKeyDown={(event) => {
                                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                                event.preventDefault();
                                const next = event.key === "Home" ? 0 : event.key === "End" ? alerts.length - 1 : (i + (event.key === "ArrowRight" ? 1 : -1) + alerts.length) % alerts.length;
                                setActiveAlert(alertKey(alerts[next]));
                                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                            }}
                            className={clsx("flex min-w-[5.5rem] flex-1 flex-col items-center gap-1 rounded-xl border px-2 py-2 text-center text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600", selected ? "border-brand-300 bg-brand-50 text-brand-700" : "border-[#eadfd5] bg-white text-surface-700")}>
                            <span aria-hidden="true" className={clsx("flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-white to-white/60 shadow-sm ring-1 ring-white/70", a.type === "danger" ? "text-danger" : "text-orange-700")}><AlertIconSvg name={a.icon} /></span>
                            <span>{a.type === "danger" ? "Urgent · " : ""}{alertLabel(a, i)}{count ? ` · ${count}` : ""}</span>
                        </button>;
                    })}
                </div>
                }
                {alerts.map((a, i) => <div key={i} id={`${id}-alert-panel-${i}`} role={alerts.length > 1 ? "tabpanel" : undefined} aria-labelledby={alerts.length > 1 ? `${id}-alert-tab-${i}` : undefined} hidden={i !== selectedIndex}>
                    {alertCard(a)}
                </div>)}
            </div>
            <div className="hidden grid-cols-1 gap-3 md:grid lg:grid-cols-3">
                {alerts.map((a, i) => <div key={i}>{alertCard(a)}</div>)}
            </div>
        </div>
    );
}

// ── Period options ────────────────────────────────────────────────────────────

const PERIODS = [
    { label: "Today",   days: 1  },
    { label: "7 days",  days: 7  },
    { label: "30 days", days: 30 },
    { label: "90 days", days: 90 },
] as const;

// ── Compact currency formatter ────────────────────────────────────────────────

function fmtCompact(n?: number | null): string {
    if (n === undefined || n === null) return "—";
    if (n >= 1_000_000) return `KES ${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000)     return `KES ${(n / 1_000).toFixed(1)}K`;
    return `KES ${n.toLocaleString("en-KE", { minimumFractionDigits: 0 })}`;
}

/** Preserve a real zero while treating missing or invalid report values as unavailable. */
function finiteReportNumber(value: unknown): number | undefined {
    if (typeof value !== "number" && typeof value !== "string") return undefined;
    if (typeof value === "string" && value.trim() === "") return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
}

function reportOrderCount(value: unknown): number | undefined {
    const count = finiteReportNumber(value);
    return count !== undefined && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

// ── Revenue KPI card with sparkline ──────────────────────────────────────────

function RevenueCard({
    revenue, collected, orders, avgValue, trend, loading, periodLabel,
}: {
    revenue?: number; collected?: number; orders?: number; avgValue?: number;
    trend: { date: string; revenue: number }[];
    loading: boolean; periodLabel: string;
}) {
    const gradientId = useId();
    const chartData = trend.map(d => ({
        date: d.date.slice(5),
        fullDate: d.date,
        revenue: finiteReportNumber(d.revenue),
    }));

    return (
        <div className="card overflow-hidden lg:col-span-2 border border-[#eadfd5] shadow-sm">
            <div className="card-body pb-2">
                <div className="flex items-start justify-between gap-4 flex-wrap">
                    <div>
                        <div className="flex items-center gap-2 mb-2"><span className="flex h-9 w-9 items-center justify-center rounded-xl bg-orange-50 text-orange-700" aria-hidden="true"><CoinIcon /></span><p className="text-xs font-semibold text-surface-600">Sales (by order date) — {periodLabel}</p></div>
                        {loading ? (
                            <div className="skeleton h-8 w-32 rounded" />
                        ) : (
                            <p className="text-3xl sm:text-4xl font-bold tracking-tight text-surface-900 tabular-nums">
                                {fmtCompact(revenue)}
                            </p>
                        )}
                        {!loading && (
                            <div className="flex items-center gap-3 mt-2 flex-wrap">
                                <span className="text-xs text-surface-500">{orders?.toLocaleString() ?? "—"} orders</span>
                                <span className="text-xs text-surface-400">·</span>
                                <span className="text-xs text-surface-500">avg {fmtCompact(avgValue)}</span>
                                <span className="text-xs text-surface-400">·</span>
                                <span className="text-xs text-success-700 font-medium" title="Settled money that arrived in the period, net of refunds — a balance paid today shows today">
                                    Collected {fmtCompact(collected)}
                                </span>
                            </div>
                        )}
                    </div>
                    {!loading && chartData.length > 0 && (
                        <Link to="/reports/sales" className="text-xs text-brand-500 hover:underline shrink-0 mt-1">
                            Full report →
                        </Link>
                    )}
                </div>
            </div>
            <div className="h-36 px-3 pb-3" role="img" aria-label={`Sales trend for ${periodLabel}: daily sales by order date`}>
                {loading ? (
                    <div className="skeleton h-full w-full rounded-xl" />
                ) : chartData.length > 0 ? (
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={chartData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                            <defs><linearGradient id={`${gradientId}-sales`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#347df4"/><stop offset="100%" stopColor="#b5d1fd"/></linearGradient></defs>
                            <XAxis dataKey="date" tick={{ fontSize: 10, fill: "var(--color-text-tertiary)" }}
                                axisLine={false} tickLine={false} interval="preserveStartEnd" />
                            <YAxis hide domain={[(min: number) => Math.min(0, min), (max: number) => Math.max(0, max)]} />
                            <ReferenceLine y={0} stroke="#c9bcb0" strokeWidth={1} />
                            <Tooltip
                                contentStyle={{ fontSize: 12, borderRadius: 8, border: "1px solid var(--color-border-tertiary)" }}
                                formatter={(v: unknown) => [fmtCompact(finiteReportNumber(v)), "Sales (order date)"]}
                                labelStyle={{ color: "var(--color-text-secondary)" }}
                            />
                            <Bar dataKey="revenue" fill={`url(#${gradientId}-sales)`} radius={[4, 4, 0, 0]} maxBarSize={28} />
                        </BarChart>
                    </ResponsiveContainer>
                ) : (
                    <div className="h-full flex items-center justify-center text-xs text-surface-400">
                        Not enough data for trend
                    </div>
                )}
            </div>
            {!loading && chartData.length > 0 && (
                <details className="px-5 pb-4 text-xs text-surface-600">
                    <summary className="w-fit cursor-pointer font-medium text-brand-600 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500">View daily sales as text</summary>
                    <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                        {chartData.map((day, i) => <li key={`${day.fullDate}-${i}`}><span>{day.fullDate}: </span>{day.revenue === undefined ? "Unavailable" : `KES ${day.revenue.toLocaleString("en-KE", { maximumFractionDigits: 20 })}`}</li>)}
                    </ul>
                </details>
            )}
        </div>
    );
}

// ── Channel split ────────────────────────────────────────────────────────────

// Step 4: the four sales buckets (Order::SALES_BUCKETS) — every order lands in
// exactly one, so the slices add up to Sales. The old Online/POS pair left
// chat and quoted orders in neither.
const CHANNELS = [
    { key: "till",   name: "Till",   color: "#78451e", base: "#FBF0D5", pattern: "vertical" },
    { key: "web",    name: "Web",    color: "#314e65", base: "#FCF8F4", pattern: "horizontal" },
    { key: "chat",   name: "Chat",   color: "#78451e", base: "#FBF0D5", pattern: "stripe" },
    { key: "quoted", name: "Quoted", color: "#314e65", base: "#FCF8F4", pattern: "dot" },
] as const;

function channelFill(row: { pattern: "vertical" | "horizontal" | "stripe" | "dot" }): string {
    return `url(#channel-${row.pattern})`;
}

function ChannelPatterns() {
    return <defs>
        <pattern id="channel-vertical" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="10" height="10" fill="#FBF0D5" /><path d="M0 0V10" stroke="#78451e" strokeWidth="1.2" /></pattern>
        <pattern id="channel-horizontal" patternUnits="userSpaceOnUse" width="10" height="10"><rect width="10" height="10" fill="#FCF8F4" /><path d="M0 0H10" stroke="#314e65" strokeWidth="1.2" /></pattern>
        <pattern id="channel-stripe" patternUnits="userSpaceOnUse" width="10" height="10" patternTransform="rotate(45)"><rect width="10" height="10" fill="#FBF0D5" /><path d="M0 0V10" stroke="#78451e" strokeWidth="1.5" /></pattern>
        <pattern id="channel-dot" patternUnits="userSpaceOnUse" width="8" height="8"><rect width="8" height="8" fill="#FCF8F4" /><circle cx="4" cy="4" r="1.2" fill="#314e65" /></pattern>
    </defs>;
}

// PostgreSQL returns numeric columns as strings over the wire — cast to numbers.
function channelData(summary: Record<string, unknown>) {
    const rows: Array<{ name: string; color: string; base: string; pattern: "vertical" | "horizontal" | "stripe" | "dot"; value: number; count: number }> = [];
    for (const c of CHANNELS) {
        const value = finiteReportNumber(summary[`${c.key}_revenue`]);
        const count = reportOrderCount(summary[`${c.key}_count`]);
        if (value === undefined || count === undefined) return undefined;
        rows.push({ name: c.name, color: c.color, base: c.base, pattern: c.pattern, value, count });
    }
    const total = rows.reduce((t, r) => t + r.value, 0);
    const orders = rows.reduce((t, r) => t + r.count, 0);
    if (!Number.isFinite(total) || !Number.isSafeInteger(orders)) return undefined;
    return { rows, total, orders };
}

/**
 * The legend keeps actual amounts and order counts next to the percentage.
 * Solid fills and patterns distinguish channels without changing proportions.
 * A shallow lower layer gives the pie depth; the top retains the true angles.
 */
function ChannelSplitCard({ summary, loading }: { summary: Record<string, unknown>; loading: boolean }) {
    const data = channelData(summary);
    const canChart = data !== undefined && data.total > 0 && data.rows.every((r) => r.value >= 0);
    const positiveRows = data?.rows.filter((r) => r.value > 0) ?? [];
    const needsPatterns = !canChart || positiveRows.length > 1;
    const summaryRevenue = finiteReportNumber(summary.total_revenue);
    const summaryOrders = reportOrderCount(summary.total_orders);
    const noChannelMessage = (summaryRevenue !== undefined && summaryRevenue !== 0) || (summaryOrders !== undefined && summaryOrders !== 0)
        ? "Channel breakdown is inconsistent with the sales summary."
        : summaryRevenue === 0 && summaryOrders === 0
          ? "No sales in this period."
          : "No channel activity reported.";

    return (
        <div className="card card-body border border-[#eadfd5] shadow-sm">
            <div className="flex items-center justify-between gap-2 mb-3">
                <p className="text-xs font-semibold text-surface-600">Channel split</p>
                <span className="text-2xs text-surface-400">
                    {!loading && data && `${data.orders.toLocaleString()} orders`}
                </span>
            </div>
            {loading ? (
                <div className="skeleton h-24 w-full rounded-xl" />
            ) : !data ? (
                <p className="text-xs text-surface-500 py-6 text-center">Channel breakdown is temporarily unavailable.</p>
            ) : data.rows.every((r) => r.value === 0 && r.count === 0) ? (
                <p className="text-xs text-surface-400 py-6 text-center">{noChannelMessage}</p>
            ) : (
                <div className="flex items-center gap-4 flex-wrap">
                    {canChart ? (
                    <div className="h-32 w-32 shrink-0" role="img" aria-label="Sales share by channel">
                        {positiveRows.length === 1 ? (
                        <svg viewBox="0 0 112 112" width="100%" height="100%" aria-hidden="true">
                            <ChannelPatterns />
                            <circle cx="56" cy="59" r="44" fill={positiveRows[0].base} stroke="#493b31" strokeWidth="1.5" />
                            <circle cx="56" cy="59" r="44" fill="#493b31" fillOpacity="0.22" />
                            <circle cx="56" cy="51" r="44" fill={positiveRows[0].base} stroke="#493b31" strokeWidth="1.5" />
                        </svg>
                        ) : (
                        <ResponsiveContainer width="100%" height="100%">
                            <PieChart>
                                <ChannelPatterns />
                                <Pie data={positiveRows} dataKey="value" nameKey="name" cy="53%"
                                    outerRadius="80%" paddingAngle={0} stroke="#493b31" strokeWidth={1.5}
                                    tooltipType="none" legendType="none" isAnimationActive={false} style={{ filter: "brightness(0.8)" }}>
                                    {positiveRows.map((d) => <Cell key={d.name} fill={channelFill(d)} />)}
                                </Pie>
                                <Pie data={positiveRows} dataKey="value" nameKey="name" cy="46%"
                                    outerRadius="80%" paddingAngle={0} stroke="#493b31" strokeWidth={1.5} isAnimationActive={false}>
                                    {positiveRows.map((d) => <Cell key={d.name} fill={channelFill(d)} />)}
                                </Pie>
                                <Tooltip contentStyle={{ fontSize: 12, borderRadius: 8, border: "1px solid var(--color-border-tertiary)" }}
                                    formatter={(v: unknown) => [fmtCompact(finiteReportNumber(v)), "Sales (order date)"]} />
                            </PieChart>
                        </ResponsiveContainer>
                        )}
                    </div>
                    ) : (
                        <p className="w-full text-xs text-surface-500">Percentage share is unavailable for these channel totals.</p>
                    )}
                    <div className="flex-1 min-w-0 space-y-2.5">
                        {data.rows.filter((d) => d.value !== 0 || d.count > 0).map((d) => (
                            <div key={d.name} className="min-w-0">
                                <div className="flex items-baseline justify-between gap-2">
                                    <span className="flex items-center gap-1.5 text-xs font-medium text-surface-700">
                                        <span aria-hidden="true" className="w-3 h-3 rounded-full shrink-0 border border-[#493b31]" style={{ backgroundColor: d.base, backgroundImage: !needsPatterns ? undefined : d.pattern === "vertical" ? "repeating-linear-gradient(90deg, transparent 0 5px, #78451e 5px 6px)" : d.pattern === "horizontal" ? "repeating-linear-gradient(0deg, transparent 0 5px, #314e65 5px 6px)" : d.pattern === "stripe" ? "repeating-linear-gradient(135deg, transparent 0 5px, #78451e 5px 6px)" : "radial-gradient(#314e65 1px, transparent 1px)", backgroundSize: d.pattern === "dot" && needsPatterns ? "6px 6px" : undefined }} />
                                        {d.name}
                                    </span>
                                    {canChart && <span className="text-sm font-bold tabular-nums" style={{ color: d.color }}>
                                        {Math.round(d.value / data.total * 100)}%
                                    </span>}
                                </div>
                                <p className="text-2xs text-surface-400 pl-4 tabular-nums">
                                    {fmtCompact(d.value)} · {d.count.toLocaleString()} orders
                                </p>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

// ── Cash collected card ───────────────────────────────────────────────────────
// Uses GET /v1/admin/payment-transactions (PaymentController::allTransactions)
// filtered to cash payments today. The /v1/admin/payments/cash-report route
// does not exist — this is the correct existing endpoint.

// Step 4: the figure is the SERVER's (stats.cash_today) — settled cash that
// arrived on the Nairobi business date, net of refunds, kept per currency with
// a KES total at the reporting rate. The old card added up cash payments the
// browser fetched by its own UTC date, refunds included.
function CashTodayCard({ cash, loading, compact = false }: {
    cash?: DashboardStats["cash_today"]; loading: boolean; compact?: boolean;
}) {
    const totalCash = cash?.kes_total ?? 0;
    const txCount   = (cash?.by_currency ?? []).reduce((n, c) => n + c.payments, 0);
    const foreign   = (cash?.by_currency ?? []).filter((c) => c.currency_code !== "KES");
    const isLoading = loading;

    if (compact) {
        return (
            <KpiTile icon="money" label={foreign.length ? "Cash today (KES, all currencies)" : "Cash today"} value={fmtCompact(totalCash)}
                tone="text-success-700" bg="bg-success-100/70"
                href="/pos/tills" loading={isLoading} />
        );
    }

    return (
        <div className="card card-body">
            <div className="flex items-center gap-2 mb-1">
                <span aria-hidden="true" className="text-success shrink-0"><QuickLinkIcon name="money" /></span>
                <p className="text-xs text-surface-500">Cash today</p>
            </div>
            {isLoading ? (
                <div className="skeleton h-7 w-24 rounded mt-1" />
            ) : (
                <>
                    <p className="text-2xl font-bold text-surface-900 tabular-nums mt-1">
                        {fmtCompact(totalCash)}
                    </p>
                    <p className="text-xs text-surface-400 mt-1">
                        {txCount} transaction{txCount !== 1 ? "s" : ""} · net of refunds
                    </p>
                    {foreign.length > 0 && (
                        <p className="text-2xs text-surface-500 mt-1">
                            {foreign.map((c) => `${c.currency_code} ${c.amount.toLocaleString("en-KE", { minimumFractionDigits: 2 })}`).join(" · ")} — KES total at the reporting rate
                        </p>
                    )}
                    {(cash?.unconverted ?? []).length > 0 && (
                        <p className="text-2xs text-warning-dark mt-1">No reporting rate for {cash!.unconverted.join(", ")}: not in the KES total.</p>
                    )}
                </>
            )}
            <Link to="/pos/tills" className="mt-2 text-2xs text-brand-500 hover:underline block">
                Tills →
            </Link>
        </div>
    );
}

// ── Compact KPI tile ──────────────────────────────────────────────────────────
// A small stat: a bold number over a label, tappable. Deliberately dense so a
// whole row of six fits on a phone without dominating the screen.

/**
 * A KPI tile. `bg` tints the whole tile rather than leaving a white box with a
 * coloured numeral — the same treatment the Production Queue stages already
 * use, which is what makes that row readable at a glance on a phone.
 */
function KpiTile({ label, icon, value, tone = "text-surface-900", bg, href, loading, badge }: {
    label: string; icon: string; value?: number | string; tone?: string; bg?: string;
    href?: string; loading?: boolean; badge?: number;
}) {
    const body = (
        <div className={clsx(
            "relative rounded-2xl px-4 py-3.5 min-h-[88px] h-full border border-white/70 shadow-sm transition-all",
            bg ?? "bg-white border border-line",
            href && "hover:opacity-80 active:scale-[0.98]",
        )}>
            <span className={clsx("absolute top-3 right-3 flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-white/95 to-white/60 shadow-sm ring-1 ring-white/60", tone)} aria-hidden="true"><QuickLinkIcon name={icon} /></span>
            {loading ? (
                <div className="skeleton h-5 w-12 rounded mb-1" />
            ) : (
                <p className={clsx("text-lg sm:text-xl font-bold leading-tight tabular-nums pr-8 break-words", tone)}>
                    {value ?? "—"}
                </p>
            )}
            <p className="text-xs text-surface-600 mt-1.5 leading-snug">{label}</p>
            {!!badge && badge > 0 && (
                <span className="absolute top-1 right-1 min-w-[16px] h-4 px-1 rounded-full bg-danger text-white text-2xs font-bold flex items-center justify-center">
                    {badge > 99 ? "99+" : badge}
                </span>
            )}
        </div>
    );
    return href ? <Link to={href} className="block h-full">{body}</Link> : body;
}

// ── Stat card ─────────────────────────────────────────────────────────────────

// ─── Tailor home ──────────────────────────────────────────────────────────────
// The tailor's landing screen answers ONE question: "what should I work on
// next?" Layout order is deliberate: a compact stat strip (numbers, not
// furniture) → My Tasks as the hero, smart-sorted by deadline risk → quick
// actions as an icon grid → recent activity last (rendered by the parent).

function TailorStatTile({ label, icon, value, tone, href, loading }: {
    label: string; icon: string; value?: number; tone: string; href: string; loading: boolean;
}) {
    return (
        <Link to={href} className="bg-white border border-line rounded-xl px-3 py-2.5 hover:border-brand-200 transition-colors">
            <div className="flex items-center justify-between gap-2"><p className={clsx("text-xl font-bold leading-tight", tone)}>{loading ? "…" : (value ?? 0)}</p><span aria-hidden="true" className={clsx("flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-white to-surface-50 shadow-sm", tone)}><QuickLinkIcon name={icon} /></span></div>
            <p className="text-2xs text-surface-500 mt-0.5 leading-tight">{label}</p>
        </Link>
    );
}

function TailorHome({ stats, isLoading, can }: {
    stats?: DashboardStats; isLoading: boolean; can: (p: string) => boolean;
}) {
    // Same smart-sorted feed as My Tasks (IntelligenceService orders it by
    // deadline-miss risk) — the dashboard shows the top of that queue.
    const { data: tasks, isLoading: tasksLoading } = useQuery<TailorHomeTask[]>({
        queryKey: ["tailor-home-tasks"],
        queryFn: () => get<TailorHomeTask[]>("/v1/tailor/tasks"),
        staleTime: 30_000,
    });
    const top = (tasks ?? []).slice(0, 4);

    const isQc = can("production.submit_qc") || can("production.approve_qc");

    const quickActions = [
        { label: "My Tasks",      href: "/production/my-tasks",   icon: <ClipboardIcon /> },
        { label: "Messages",      href: "/comms",                 icon: <QuickLinkIcon name="message" /> },
        { label: "Notifications", href: "/notifications",         icon: <QuickLinkIcon name="bell" />, badge: stats?.unread_notifications },
        { label: "Calendar",      href: "/production/calendar",   icon: <QuickLinkIcon name="calendar" /> },
    ];

    // The shared Production due wording and thresholds (productionUi), on the
    // business calendar — the same words as My Tasks and the order page.
    const dueChip = (t: TailorHomeTask) => {
        const due = dueInfo(t.production_order?.due_date, t.production_order?.status);
        if (due.tone === "none") return null;
        const pill = { overdue: "bg-danger-light", today: "bg-warning-light", soon: "bg-warning-light", later: "bg-surface-100", none: "" }[due.tone];
        return <span className={clsx("text-2xs font-bold rounded-full px-2 py-0.5 whitespace-nowrap", pill, DUE_TONE_CLS[due.tone])}>{due.label}</span>;
    };

    return (
        <div className="space-y-4">
            {/* THE HERO — what to work on next */}
            <div className="card overflow-hidden">
                <div className="card-header flex items-center justify-between">
                    <h2 className="font-semibold text-sm text-surface-900">My Tasks</h2>
                    <Link to="/production/my-tasks" className="text-xs font-semibold text-brand-600 hover:text-brand-700">Open all →</Link>
                </div>
                <div className="divide-y divide-line">
                    {tasksLoading ? (
                        <div className="py-8 text-center text-sm text-surface-400">Loading…</div>
                    ) : top.length === 0 ? (
                        <div className="py-8 text-center">
                            <p className="text-sm font-medium text-surface-500">Nothing assigned right now</p>
                            <p className="text-xs text-surface-400 mt-1">New work will appear here the moment it's assigned to you.</p>
                        </div>
                    ) : top.map((t, i) => (
                        <Link key={t.id} to="/production/my-tasks"
                            className={clsx("flex items-center gap-3 px-4 py-3 hover:bg-surface-50 transition-colors", i === 0 && "bg-brand-50/40")}>
                            <span className={clsx("w-7 h-7 rounded-full flex items-center justify-center text-2xs font-bold shrink-0",
                                t.status === "in_progress" ? "bg-brand-500 text-white" : "bg-surface-100 text-surface-500")}>
                                {i + 1}
                            </span>
                            <div className="flex-1 min-w-0">
                                <p className="text-sm font-semibold text-surface-900 truncate">
                                    {t.production_order?.product?.translations?.[0]?.name ?? t.production_order?.order_number ?? "Task"}
                                </p>
                                <p className="text-2xs text-surface-400 truncate">
                                    {t.stage?.name}{t.production_order?.order_number ? ` · ${t.production_order.order_number}` : ""}
                                    {t.blocked_by_stage ? ` · 🔒 waiting on ${t.blocked_by_stage}` : ""}
                                </p>
                            </div>
                            <div className="shrink-0 flex flex-col sm:flex-row items-end sm:items-center gap-1 sm:gap-2">
                                {dueChip(t)}
                                {t.status === "in_progress" && (
                                    <span className="text-2xs font-bold text-brand-600 bg-brand-50 border border-brand-200 rounded-full px-2 py-0.5">In progress</span>
                                )}
                            </div>
                        </Link>
                    ))}
                </div>
            </div>

            {/* Compact stat strip — numbers at a glance, after the work itself */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <TailorStatTile icon="clock" label="Active"   value={stats?.production_in_progress} tone="text-brand-600"  href="/production/my-tasks" loading={isLoading} />
                <TailorStatTile icon="queue" label="In queue" value={stats?.production_queue}       tone="text-info"       href="/production/my-tasks" loading={isLoading} />
                <TailorStatTile icon="overdue" label="Overdue"  value={stats?.production_overdue}     tone="text-danger"     href="/production/my-tasks" loading={isLoading} />
                {isQc
                    ? <TailorStatTile icon="quality" label="QC pending" value={stats?.production_qc_pending} tone="text-accent-600" href="/production/qc" loading={isLoading} />
                    : <TailorStatTile icon="bell" label="Alerts"     value={stats?.unread_notifications}  tone="text-warning-dark" href="/notifications" loading={isLoading} />}
            </div>

            {/* Quick actions — icons with a name, one row, not furniture */}
            <div className="grid grid-cols-4 gap-2.5">
                {quickActions.map((a) => (
                    <Link key={a.href} to={a.href}
                        className="relative bg-white border border-line rounded-xl py-3 flex flex-col items-center gap-1.5 hover:border-brand-200 hover:bg-brand-50/30 transition-colors">
                        <span className="text-surface-500">{a.icon}</span>
                        <span className="text-2xs font-semibold text-surface-600">{a.label}</span>
                        {!!a.badge && (
                            <span className="absolute top-1.5 right-1.5 min-w-[16px] h-4 px-1 rounded-full bg-danger text-white text-2xs font-bold flex items-center justify-center">{a.badge > 99 ? "99+" : a.badge}</span>
                        )}
                    </Link>
                ))}
            </div>
        </div>
    );
}

function StatCard({
    label, value, icon, color, loading, href, badge,
}: {
    label: string; value?: number | string; icon: React.ReactNode;
    color: string; loading?: boolean; href?: string; badge?: number;
}) {
    const navigate = useNavigate();
    const inner = (
        <div className="card p-5 flex items-center gap-4 group">
            <div className={clsx("w-11 h-11 rounded-xl flex items-center justify-center shrink-0 relative", color)}>
                {icon}
                {badge && badge > 0 ? (
                    <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 bg-danger text-white text-2xs font-bold rounded-full flex items-center justify-center">
                        {badge > 99 ? "99+" : badge}
                    </span>
                ) : null}
            </div>
            <div className="min-w-0 flex-1">
                {loading ? (
                    <>
                        <div className="skeleton h-6 w-16 rounded mb-1" />
                        <div className="skeleton h-3 w-24 rounded" />
                    </>
                ) : (
                    <>
                        <p className="font-display text-2xl font-bold text-surface-900 leading-none">
                            {value?.toLocaleString() ?? "—"}
                        </p>
                        <p className="text-xs text-surface-500 mt-1">{label}</p>
                    </>
                )}
            </div>
            {href && !loading && (
                <svg className="w-4 h-4 text-surface-500 group-hover:text-brand-400 transition-colors shrink-0"
                    fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                </svg>
            )}
        </div>
    );
    if (href) return (
        <button className="text-left w-full" onClick={() => navigate(href)}>{inner}</button>
    );
    return inner;
}

// ── Production mini-board ─────────────────────────────────────────────────────

function ProductionSummaryCard({ stats, loading }: { stats?: DashboardStats; loading: boolean }) {
    const stages = [
        { key: "production_draft",       label: "Draft",       icon: "draft",   color: "text-surface-600", bg: "bg-surface-50",      href: "/production?status=draft"       },
        { key: "production_queue",       label: "In Queue",    icon: "queue",   color: "text-brand-600",   bg: "bg-brand-50",         href: "/production?status=pending"     },
        { key: "production_in_progress", label: "In Progress", icon: "clock",   color: "text-info",        bg: "bg-info-light",       href: "/production?status=in_progress" },
        { key: "production_qc_pending",  label: "QC",          icon: "quality", color: "text-accent-600",  bg: "bg-accent-50",        href: "/production?status=qc_pending"  },
    ] as const;

    return (
        <div className="card h-full overflow-hidden border border-[#eadfd5] shadow-sm">
            <div className="card-header flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-semibold text-sm text-surface-900 flex flex-wrap items-center gap-2">
                    <svg aria-hidden="true" className="w-4 h-4 text-orange-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18"/></svg>
                    Production Queue
                    {(stats?.production_overdue ?? 0) > 0 && (
                        <span className="badge text-2xs badge-danger">
                            {stats!.production_overdue} overdue
                        </span>
                    )}
                </h2>
                <Link to="/production" className="whitespace-nowrap text-xs text-brand-500 hover:underline">View all →</Link>
            </div>
            {/* Production stages wrap on narrow screens for legibility. */}
            <div className="card-body grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-2 2xl:grid-cols-4 gap-3">
                {stages.map(({ key, label, icon, color, bg, href }) => (
                    <Link key={key} to={href}
                        className={clsx("rounded-2xl p-4 text-left hover:opacity-80 transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500", bg)}>
                        <span aria-hidden="true" className={clsx("mb-2 inline-flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-white/90 to-white/50 shadow-sm", color)}><QuickLinkIcon name={icon} /></span>
                        {loading ? (
                            <div className="skeleton h-6 w-8 rounded mb-1" />
                        ) : (
                            <p className={clsx("text-lg sm:text-2xl font-bold", color)}>
                                {(stats?.[key] ?? 0).toLocaleString()}
                            </p>
                        )}
                        <p className="text-xs font-medium text-surface-600 mt-1 leading-tight">{label}</p>
                    </Link>
                ))}
            </div>
        </div>
    );
}

// ── Page ─────────────────────────────────────────────────────────────────────

// ── Role-aware greeting subtitle ──────────────────────────────────────────────

// `moneyLabel` is the server's account of whose figures this dashboard shows
// and for how long ("today, at your outlet") — FinancialVisibility::describe.
function roleSubtitle(roles: string[], floorWorker: boolean, moneyLabel?: string): string {
    if (floorWorker)                            return "Check your assigned tasks and stay on top of your production work.";
    if (roles.includes("pos_clerk"))            return "Open a register and start serving customers.";
    if (roles.includes("procurement_officer"))  return "Manage purchase orders, suppliers, and incoming stock.";
    if (roles.includes("production_manager"))   return "Here's the production floor today — what's queued, moving, and late.";
    if (moneyLabel && moneyLabel !== "across your business") return `Figures shown are ${moneyLabel}.`;
    if (roles.includes("outlet_manager"))       return "Here's what's happening at your outlet today.";
    return "Here's what's happening across your business today.";
}

// ── Role-aware stat grid ───────────────────────────────────────────────────────

function RoleStatGrid({
    stats, isLoading, roles, floorWorker, can, fmtCurrency,
}: {
    stats?: DashboardStats; isLoading: boolean; roles: string[]; floorWorker: boolean;
    can: (p: string) => boolean; fmtCurrency: (n?: number) => string;
}) {
    // ── Platform-only (system admin) — accounts, not the business (4D) ──────
    if (stats?.platform_only) {
        return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <StatCard label="Staff Accounts"  value={stats?.staff_users}
                    loading={isLoading} color="bg-brand-50 text-brand-600"
                    href="/settings/users" icon={<QuickLinkIcon name="user" />} />
                <StatCard label="Active Accounts" value={stats?.active_users}
                    loading={isLoading} color="bg-success-light text-success"
                    href="/settings/users" icon={<QuickLinkIcon name="user" />} />
                <StatCard label="All Accounts"    value={stats?.total_users}
                    loading={isLoading} color="bg-surface-100 text-surface-600"
                    href="/settings/users" icon={<QuickLinkIcon name="user" />} />
                <StatCard label="Notifications"   value={stats?.unread_notifications}
                    loading={isLoading} color="bg-warning-light text-warning-dark"
                    href="/notifications" badge={stats?.unread_notifications} icon={<QuickLinkIcon name="bell" />} />
            </div>
        );
    }

    // ── Floor worker — the full worker home, not just a stat grid. Decided by
    // permission (lib/homePath isFloorWorker), the same rule as the landing
    // page, not by the role name "tailor". ───────────────────────────────────
    if (floorWorker) {
        return <TailorHome stats={stats} isLoading={isLoading} can={can} />;
    }

    // ── POS Clerk view ───────────────────────────────────────────────────────
    if (roles.includes("pos_clerk")) {
        // A cashier's orders are scoped to their own sales, so these figures
        // are theirs — not the shop's. Labelled to say so: "Today's Sales"
        // over a number that counts only your own reads as the business having
        // had a very quiet day.
        return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {stats?.cash_today && <CashTodayCard cash={stats.cash_today} loading={isLoading} />}
                <StatCard label="Your Sales Today"   value={fmtCurrency(stats?.today_sales)}
                    loading={isLoading} color="bg-success-light text-success"
                    href="/sales/orders" icon={<CoinIcon />} />
                <StatCard label="Your Collected Today" value={fmtCurrency(stats?.today_collected)}
                    loading={isLoading} color="bg-success-light text-success"
                    href="/sales/orders" icon={<CoinIcon />} />
                <StatCard label="Your Orders Today"  value={stats?.today_orders}
                    loading={isLoading} color="bg-brand-50 text-brand-600"
                    href="/sales/orders" icon={<ClipboardIcon />} />
                <StatCard label="Notifications"   value={stats?.unread_notifications}
                    loading={isLoading} color="bg-warning-light text-warning-dark"
                    href="/notifications" badge={stats?.unread_notifications} icon={<QuickLinkIcon name="bell" />} />
            </div>
        );
    }

    // ── Production Manager view — the floor, nothing else. These counts are
    // over the orders visibleTo() opens, which for this role is the whole
    // floor (it holds manage_assignees). ─────────────────────────────────────
    if (roles.includes("production_manager")) {
        return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                <StatCard label="Overdue"        value={stats?.production_overdue}
                    loading={isLoading} color="bg-danger-light text-danger"
                    href="/production/orders?status=overdue" icon={<QuickLinkIcon name="overdue" />} />
                <StatCard label="In Queue"       value={stats?.production_queue}
                    loading={isLoading} color="bg-brand-50 text-brand-600"
                    href="/production/orders?status=pending" icon={<QuickLinkIcon name="queue" />} />
                <StatCard label="In Progress"    value={stats?.production_in_progress}
                    loading={isLoading} color="bg-info-light text-info"
                    href="/production/wip" icon={<ClockIcon />} />
                <StatCard label="Awaiting QC"    value={stats?.production_qc_pending}
                    loading={isLoading} color="bg-accent-50 text-accent-600"
                    href="/production/qc" icon={<QuickLinkIcon name="quality" />} />
            </div>
        );
    }

    // ── Procurement Officer view ─────────────────────────────────────────────
    if (roles.includes("procurement_officer")) {
        return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                <StatCard label="Low Stock Alerts"  value={stats?.low_stock_products}
                    loading={isLoading} color="bg-danger-light text-danger"
                    href="/inventory/low-stock" icon={<QuickLinkIcon name="low-stock" />} />
                <StatCard label="Active Products"   value={stats?.total_products}
                    loading={isLoading} color="bg-surface-100 text-surface-600"
                    href="/catalogue/products" icon={<BoxIcon />} />
                <StatCard label="Pending Orders"    value={stats?.pending_orders}
                    loading={isLoading} color="bg-warning-light text-warning-dark"
                    href="/sales/orders?status=pending" icon={<ClockIcon />} />
                <StatCard label="Notifications"     value={stats?.unread_notifications}
                    loading={isLoading} color="bg-info-light text-info"
                    href="/notifications" badge={stats?.unread_notifications} icon={<QuickLinkIcon name="bell" />} />
            </div>
        );
    }

    // ── Outlet Manager view ──────────────────────────────────────────────────
    if (roles.includes("outlet_manager")) {
        return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {stats?.cash_today && <CashTodayCard cash={stats.cash_today} loading={isLoading} />}
                <StatCard label="Sales today"   value={fmtCurrency(stats?.today_sales)}
                    loading={isLoading} color="bg-success-light text-success"
                    href="/sales/orders" icon={<CoinIcon />} />
                <StatCard label="Collected today" value={fmtCurrency(stats?.today_collected)}
                    loading={isLoading} color="bg-success-light text-success"
                    href="/sales/orders" icon={<CoinIcon />} />
                <StatCard label="Orders today (confirmed or paid)"  value={stats?.today_orders}
                    loading={isLoading} color="bg-brand-50 text-brand-600"
                    href="/sales/orders" icon={<ClipboardIcon />} />
                <StatCard label="Carts waiting"  value={stats?.carts_waiting}
                    loading={isLoading} color="bg-surface-100 text-surface-600"
                    href="/sales/orders?status=pending" icon={<ClockIcon />} />
                <StatCard label="In progress"  value={stats?.in_progress_orders}
                    loading={isLoading} color="bg-warning-light text-warning-dark"
                    href="/sales/orders?status=processing" icon={<ClockIcon />} />
                <StatCard label="Low Stock Alerts" value={stats?.low_stock_products}
                    loading={isLoading} color="bg-danger-light text-danger"
                    href="/inventory/low-stock" icon={<QuickLinkIcon name="low-stock" />} />
                <StatCard label="Shipments In Transit" value={stats?.shipments_in_transit}
                    loading={isLoading} color="bg-accent-50 text-accent-600"
                    href="/sales/shipments" icon={<TruckIcon />} />
                <StatCard label="Payments to approve"   value={stats?.pending_payment_approvals}
                    loading={isLoading} color="bg-warning-light text-warning-dark"
                    href="/approvals" badge={stats?.pending_payment_approvals} icon={<QuickLinkIcon name="payment" />} />
            </div>
        );
    }

    // ── Admin / Super Admin ──────────────────────────────────────────────────
    // Two dense rows of small tiles instead of nine billboard cards. Row 1 is
    // the day's trading numbers (cash leads); row 2 the operational watch-list.
    // Small on purpose — the whole picture fits a phone above the fold.
    return (
        <div className="space-y-2.5">
            {/* Today's trading — tinted so each number is findable by colour. */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                {stats?.cash_today && <CashTodayCard compact cash={stats.cash_today} loading={isLoading} />}
                <KpiTile icon="money" label="Sales today"   value={fmtCompact(stats?.today_sales)}
                    tone="text-success-700" bg="bg-success-50"
                    loading={isLoading} href="/sales/orders" />
                <KpiTile icon="money" label="Collected today"   value={fmtCompact(stats?.today_collected)}
                    tone="text-success-700" bg="bg-success-50"
                    loading={isLoading} href="/sales/orders" />
                <KpiTile icon="order" label="Orders today"  value={stats?.today_orders}
                    tone="text-brand-700" bg="bg-brand-50"
                    loading={isLoading} href="/sales/orders" />
                <KpiTile icon="cart-wait" label="Carts waiting"  value={stats?.carts_waiting}
                    tone="text-surface-600" bg="bg-surface-100"
                    loading={isLoading} href="/sales/orders?status=pending" />
                <KpiTile icon="clock" label="In progress"  value={stats?.in_progress_orders}
                    tone="text-warning-dark" bg="bg-warning-light"
                    loading={isLoading} href="/sales/orders?status=processing" />
                <KpiTile icon="customer" label="Customers"       value={stats?.customers}
                    tone="text-info-700" bg="bg-info-50"
                    loading={isLoading} href="/sales/customers" />
                <KpiTile icon="box" label="Active Products" value={stats?.total_products}
                    tone="text-accent-700" bg="bg-accent-50"
                    loading={isLoading} href="/catalogue/products" />
            </div>
            {/* The watch-list wraps on phones so figures remain legible. */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <KpiTile icon="low-stock" label="Low Stock"        value={stats?.low_stock_products}
                    tone="text-danger" bg="bg-danger-light"
                    loading={isLoading} href="/inventory/low-stock" />
                <KpiTile icon="shipment" label="In Transit"       value={stats?.shipments_in_transit}
                    tone="text-info-700" bg="bg-info-50"
                    loading={isLoading} href="/sales/shipments" />
                <KpiTile icon="payment" label="Payments to approve" value={stats?.pending_payment_approvals}
                    tone="text-warning-dark" bg="bg-warning-light"
                    loading={isLoading} href="/approvals"
                    badge={stats?.pending_payment_approvals} />
                <KpiTile icon="order" label={stats?.open_pos ? `Open POs · ${fmtCompact(stats.open_pos.kes_value)}` : "Open POs"}
                    value={stats?.open_pos?.count}
                    tone="text-info-700" bg="bg-info-50"
                    loading={isLoading} href="/procurement/purchase-orders" />
            </div>
        </div>
    );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function DashboardPage() {
    const { user } = useAuthStore();
    const { can, isAdmin } = usePermissions();

    // Derive roles from the auth store user
    const allRoles: string[] = user?.roles?.map((r: { name: string }) => r.name) ?? [];
    // A super admin who also holds a working role (owner, 2026-11-09: "Super
    // Admin should be able to have all these roles") keeps the owner's
    // dashboard — the till role must not shrink it to a cashier's view.
    const roles: string[] = allRoles.includes("super_admin")
        ? allRoles.filter((r) => r === "super_admin" || r === "admin")
        : allRoles;
    const floorWorker = useIsFloorWorker();

    const [period, setPeriod] = useState<typeof PERIODS[number]>(PERIODS[1]); // 7 days default

    const { data, isLoading } = useQuery({
        queryKey: ["dashboard"],
        queryFn:  () => get<{ stats: DashboardStats; recent_activity: ActivityItem[]; alerts: DashboardAlert[] }>(
            "/v1/admin/dashboard"
        ),
        refetchInterval: 2 * 60_000,
        retry: false,
    });

    // Roles that should not see business-wide financials. The revenue row is
    // the Sales & Orders report's figures, and its endpoints check
    // reports.sales (Phase 3A) — without it the row could only fail. That
    // covers anyone the reports engine would refuse, the system admin among
    // them (4D).
    const hideFinancials = !can("reports.sales") || floorWorker
        || roles.some(r => ["tailor", "procurement_officer"].includes(r));

    // Rich KPIs + revenue trend from the reporting engine
    // Skipped for roles that won't see the revenue row.
    useQuery({
        queryKey: ["dashboard-kpis", period.days],
        queryFn:  () => reportsApi.dashboardKpis(period.days),
        staleTime: 3 * 60_000,
        enabled:  !hideFinancials,
    });

    // Sales summary (channel split) for the same period, on the NAIROBI
    // business date (Step 4): toISOString() is UTC, which is yesterday for
    // three hours every morning.
    const nairobiToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const _today    = new Date(`${nairobiToday}T00:00:00Z`);
    const startDate = new Date(_today); startDate.setUTCDate(_today.getUTCDate() - period.days + 1);
    const _fmt      = (d: Date) => d.toISOString().slice(0, 10);

    const { data: salesData, isLoading: salesLoading, isError: salesError, refetch: retrySales } = useQuery({
        queryKey: ["dashboard-sales-summary", period.days],
        queryFn:  () => reportsApi.salesSummary({
            start_date: _fmt(startDate),
            end_date:   _fmt(_today),
        }),
        staleTime: 3 * 60_000,
        enabled:  !hideFinancials,
    });

    const stats    = data?.stats;
    const activity = data?.recent_activity ?? [];
    const alerts   = data?.alerts          ?? [];
    // Use salesSummary as the single source of truth for the revenue row.
    // dashboardKpis uses now()->subDays(N) which preserves wall-clock time
    // and can miss same-day orders; salesSummary uses midnight boundaries.
    const salesSummary = salesData as SalesSummaryResponse | undefined;
    const summary  = salesSummary?.summary ?? {};
    const trend    = salesSummary?.daily_breakdown ?? [];
    const revenueValue = finiteReportNumber(summary.total_revenue);
    const orderCount = reportOrderCount(summary.total_orders);
    const averageValue = finiteReportNumber(summary.avg_order_value) ?? (
        orderCount !== undefined && orderCount > 0 && revenueValue !== undefined
            ? revenueValue / orderCount
            : undefined
    );

    const hour     = new Date().getHours();
    const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

    const fmtCurrency = (n?: number) =>
        n !== undefined ? `KES ${n.toLocaleString("en-KE", { minimumFractionDigits: 0 })}` : "—";

    const quickActions = useQuickActions(stats, roles, can, floorWorker)
        .filter(action => canOpenQuickAction(action.href, can));
    const canViewReports = canOpenQuickAction("/reports", can);
    const hasProductionSummary = (can("production.view") || isAdmin) && !floorWorker;
    const hasQuickActions = !floorWorker && (quickActions.length > 0 || canViewReports);

    return (
        <div className="animate-fade-in space-y-4 sm:space-y-6">
            {/* Header + period toggle */}
            <div className="relative isolate flex flex-wrap items-start justify-between gap-5 overflow-hidden rounded-3xl border border-[#eadfd5] bg-gradient-to-br from-[#fffdfb] via-[#fff8f0] to-[#f2e2d2] px-5 py-6 sm:px-7 sm:py-7">
                {/* Abstract architectural lines provide warmth without obscuring content. */}
                <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 -z-10 hidden w-[38%] overflow-hidden sm:block">
                    <div className="absolute -right-10 -top-28 h-72 w-72 rounded-full border border-[#d6b89a]/40 bg-[#ead1b8]/30" />
                    <div className="absolute -right-4 -top-24 h-72 w-72 rounded-full border border-[#cfaa89]/35" />
                    <div className="absolute right-5 -top-20 h-72 w-72 rounded-full border border-[#cfaa89]/25" />
                </div>
                <div className="min-w-0">
                    <p className="mb-2 text-[10px] font-bold uppercase tracking-[0.18em] text-brand-600">Bethany House · Dashboard</p>
                    <h1 className="page-title tracking-tight">{greeting}, {user?.first_name ?? "there"}</h1>
                    <p className={clsx("page-subtitle", floorWorker && "hidden sm:block")}>{roleSubtitle(roles, floorWorker, user?.money_view?.label)}</p>
                    <div aria-hidden="true" className="mt-4 h-1 w-12 rounded-full bg-gradient-to-r from-amber-300 to-amber-700" />
                </div>
                <div className={clsx("flex max-w-full flex-col items-start gap-2 min-[1150px]:items-end", hideFinancials && "hidden min-[1150px]:flex")}>
                    <div aria-hidden="true" className="pointer-events-none hidden h-32 w-48 items-center justify-center overflow-hidden min-[1150px]:flex">
                        <img src={dashboardPlant} alt="" draggable={false} decoding="async" className="h-40 w-48 shrink-0 object-contain" />
                    </div>
                    {!hideFinancials && (
                    <div className="flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-[#eadfd5] bg-white/90 p-1 shadow-sm" aria-label="Reporting period">
                        {PERIODS.map(pr => (
                            <button key={pr.days}
                                onClick={() => setPeriod(pr)} aria-pressed={period.days === pr.days}
                                className={clsx(
                                    "px-3 py-1.5 rounded-lg text-xs font-medium transition-all",
                                    period.days === pr.days
                                        ? "bg-surface-900 text-white shadow-sm"
                                        : "text-surface-500 hover:text-surface-700",
                                )}>
                                {pr.label}
                            </button>
                        ))}
                    </div>
                    )}
                </div>
            </div>

            {/* Alert bar. Not on a floor worker's home: their one alert is
                "N production orders overdue", which the Overdue tile and each
                task's due chip already say — three signals for one fact
                pushed their tasks below the fold. */}
            {!floorWorker && <AlertBar alerts={alerts} />}

            {/* People (C1): your day, and for a manager the team now and what needs them. */}
            <PeopleDayBlock />

            {/* Revenue row: sparkline + channel split + cash today
                 Hidden for roles that have no business seeing financials:
                 tailors work on production tasks, procurement officers manage
                 purchasing, POS clerks see only their own till summary. */}
            {!hideFinancials && salesError && (
                <div role="alert" className="rounded-2xl border border-warning/20 bg-warning-light px-5 py-4 flex flex-wrap items-center justify-between gap-3 text-sm text-warning-dark">
                    <span>{salesData ? "Showing the last available sales summary. The latest update could not be loaded." : "Sales summary is temporarily unavailable."}</span>
                    <button type="button" onClick={() => void retrySales()} className="font-semibold underline underline-offset-4">Try again</button>
                </div>
            )}
            {!hideFinancials && !(salesError && !salesData) && (
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    <RevenueCard
                        revenue={revenueValue}
                        collected={finiteReportNumber(summary.total_collected)}
                        orders={orderCount}
                        /* Fall back to revenue ÷ orders — the summary omits
                           avg_order_value on some periods, which rendered "avg —". */
                        avgValue={averageValue}
                        trend={trend}
                        loading={salesLoading}
                        periodLabel={period.label.toLowerCase()}
                    />
                    {/* One channel card — donut for share, revenue in the legend */}
                    <ChannelSplitCard summary={summary} loading={salesLoading} />
                </div>
            )}

            {/* Role-aware stat grid */}
            <RoleStatGrid
                stats={stats} isLoading={isLoading}
                roles={roles} floorWorker={floorWorker} can={can}
                fmtCurrency={fmtCurrency}
            />

            {/* Operational panels sit together on wide screens and stack on smaller ones. */}
            <div className={clsx("grid grid-cols-1 items-start gap-4", hasProductionSummary && hasQuickActions ? "xl:grid-cols-3" : (hasProductionSummary || hasQuickActions) && "xl:grid-cols-2")}>
                {hasProductionSummary && <ProductionSummaryCard stats={stats} loading={isLoading} />}
                {hasQuickActions && <QuickActionsPanel actions={quickActions} canViewReports={canOpenQuickAction("/reports", can)} />}

            {/* Recent activity remains informational, after operational actions. */}
            <div className="card h-full overflow-hidden border border-[#eadfd5] shadow-sm">
                <div className="card-header">
                    <h2 className="flex items-center gap-2 font-semibold text-sm text-surface-900"><span aria-hidden="true" className="text-orange-700"><ClockIcon /></span>Recent Activity</h2>
                </div>
                <div className="divide-y divide-line">
                    {isLoading ? (
                        Array.from({ length: 5 }).map((_, i) => (
                            <div key={i} className="px-5 py-3.5 flex items-center gap-3">
                                <div className="skeleton w-8 h-8 rounded-full shrink-0" />
                                <div className="flex-1 space-y-1.5">
                                    <div className="skeleton h-3.5 w-48 rounded" />
                                    <div className="skeleton h-3 w-32 rounded" />
                                </div>
                                <div className="skeleton h-3 w-16 rounded" />
                            </div>
                        ))
                    ) : activity.length === 0 ? (
                        <div className="px-5 py-10 text-center text-sm text-surface-400">
                            No recent activity found.
                        </div>
                    ) : (
                        activity.map((item, i) => (
                            <div key={i} className="px-5 py-3.5 flex items-center gap-3 hover:bg-surface-50/50 transition-colors">
                                <div className="w-9 h-9 rounded-full bg-brand-50 flex items-center justify-center shrink-0 text-brand-700 text-xs font-semibold ring-4 ring-white">
                                    {item.user?.[0]?.toUpperCase() ?? "?"}
                                </div>
                                <div className="flex-1 min-w-0">
                                    <p className="text-sm text-surface-800 truncate">{item.description}</p>
                                    <p className="text-xs text-surface-400 mt-0.5">{item.user}</p>
                                </div>
                                <span className="text-xs text-surface-400 shrink-0 whitespace-nowrap">{item.time}</span>
                            </div>
                        ))
                    )}
                </div>
            </div>
            </div>
        </div>
    );
}

// ── Quick link icons ──────────────────────────────────────────────────────────

const QuickLinkIcon = ({ name }: { name: string }) => {
    const cls = "w-5 h-5";
    const s = { fill: "none" as const, viewBox: "0 0 24 24", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true as const };
    if (name === "overdue")       return <AlertIconSvg name="production" />;
    if (name === "money" || name === "expense") return <svg className={cls} {...s}><ellipse cx="11" cy="7" rx="7" ry="3" fill="currentColor" fillOpacity=".12"/><path d="M4 7v4c0 1.7 3.1 3 7 3s7-1.3 7-3V7M4 11v4c0 1.7 3.1 3 7 3s7-1.3 7-3v-4M4 15v2c0 1.7 3.1 3 7 3s7-1.3 7-3v-2"/></svg>;
    if (name === "payment")       return <svg className={cls} {...s}><rect x="2" y="5" width="20" height="14" rx="2" fill="currentColor" fillOpacity=".1"/><circle cx="11" cy="12" r="3"/><path d="m16 13 1.5 1.5L21 11"/></svg>;
    if (name === "order" || name === "draft") return <svg className={cls} {...s}><path d="M6 3h9l4 4v14H6z" fill="currentColor" fillOpacity=".08"/><path d="M15 3v4h4M9 11h7M9 15h7M9 18h4"/></svg>;
    if (name === "queue")         return <svg className={cls} {...s}><path d="m12 3 9 5-9 5-9-5 9-5Z" fill="currentColor" fillOpacity=".12"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/></svg>;
    if (name === "clock")         return <svg className={cls} {...s}><circle cx="12" cy="12" r="9" fill="currentColor" fillOpacity=".08"/><path d="M12 7v5l3 2"/></svg>;
    if (name === "quality")       return <svg className={cls} {...s}><circle cx="12" cy="12" r="9" fill="currentColor" fillOpacity=".08"/><path d="m8 12 3 3 5-6"/></svg>;
    if (name === "cart" || name === "cart-wait") return <svg className={cls} {...s}><path d="M2 4h2l2.2 10h10.5l2-7H5" fill="currentColor" fillOpacity=".08"/><circle cx="8" cy="19" r="1.5"/><circle cx="16" cy="19" r="1.5"/>{name === "cart-wait" && <><circle cx="19" cy="5" r="3.5" fill="white"/><path d="M19 3.5v1.8l1 0.7"/></>}</svg>;
    if (name === "low-stock")     return <svg className={cls} {...s}><path d="m12 3 8 5v7l-8 5-8-5V8l8-5Z" fill="currentColor" fillOpacity=".08"/><path d="m4 8 8 5 8-5M12 13v7"/><circle cx="19" cy="18" r="3" fill="white"/><path d="M19 16.5v2M19 20h.01"/></svg>;
    if (name === "user")          return <svg className={cls} {...s}><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>;
    if (name === "production")    return <svg className={cls} {...s}><path d="M3 20V9l6 3V8l6 3V5h3v15H3Z" fill="currentColor" fillOpacity=".08"/><path d="M7 17h1M11 17h1M15 17h1"/></svg>;
    if (name === "check")         return <svg className={cls} {...s}><polyline points="20 6 9 17 4 12"/></svg>;
    if (name === "box")           return <svg className={cls} {...s}><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>;
    if (name === "clipboard")     return <svg className={cls} {...s}><path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/></svg>;
    if (name === "calendar")      return <svg className={cls} {...s}><rect x="3" y="5" width="18" height="16" rx="2" fill="currentColor" fillOpacity=".08"/><path d="M7 3v4M17 3v4M3 10h18M7 14h2M12 14h2M7 18h2"/></svg>;
    if (name === "tasks")         return <svg className={cls} {...s}><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg>;
    if (name === "bell")          return <svg className={cls} {...s}><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>;
    if (name === "message")       return <svg className={cls} {...s}><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>;
    if (name === "scissors")      return <svg className={cls} {...s}><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>;
    if (name === "profile")       return <svg className={cls} {...s}><path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="12" cy="7" r="4"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>;
    if (name === "pos")           return <svg className={cls} {...s}><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/><path d="M7 7h.01M11 7h.01M15 7h.01M7 11h.01M11 11h.01M15 11h.01"/></svg>;
    if (name === "transfer")      return <svg className={cls} {...s}><path d="M5 12h14M12 5l7 7-7 7"/></svg>;
    if (name === "purchase")      return <svg className={cls} {...s}><path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>;
    if (name === "shipment")      return <svg className={cls} {...s}><rect x="1" y="3" width="15" height="13" rx="1"/><path d="M16 8h4l3 5v4h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>;
    if (name === "report")        return <svg className={cls} {...s}><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>;
    if (name === "material")      return <svg className={cls} {...s}><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/></svg>;
    if (name === "grn")           return <svg className={cls} {...s}><path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 12l2 2 4-4"/></svg>;
    if (name === "customer")      return <svg className={cls} {...s}><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"/></svg>;
    return null;
};

// ── Role-aware quick actions ───────────────────────────────────────────────────

interface QuickAction {
    label: string;
    href: string;
    icon: string;
    badge?: number;
    highlight?: boolean; // true = accent colour treatment
}

/**
 * Returns the ordered list of quick actions for the current user based on
 * their role and permissions. The first role match wins, so be specific-first.
 */
function useQuickActions(
    stats: DashboardStats | undefined,
    roles: string[],
    can: (p: string) => boolean,
    floorWorker: boolean,
): QuickAction[] {
    // ── Floor worker ─────────────────────────────────────────────────────────
    if (floorWorker) {
        return [
            { label: "My Tasks",          href: "/production/my-tasks", icon: "tasks",   highlight: true },
            { label: "Messages",          href: "/comms",               icon: "message"  },
            { label: "Notifications",     href: "/notifications",       icon: "bell",    badge: stats?.unread_notifications },
            { label: "Production Orders", href: "/production",          icon: "scissors" },
            { label: "My Profile",        href: "/settings/profile",             icon: "profile"  },
        ];
    }

    // ── POS Clerk ────────────────────────────────────────────────────────────
    if (roles.includes("pos_clerk")) {
        return [
            { label: "Open POS",         href: "/pos",              icon: "pos",      highlight: true },
            { label: "New Order",        href: "/sales/orders",     icon: "order"     },
            { label: "New Customer",     href: "/sales/customers",  icon: "customer"  },
            { label: "Notifications",    href: "/notifications",    icon: "bell",     badge: stats?.unread_notifications },
            { label: "Messages",         href: "/comms",            icon: "message"   },
            { label: "My Profile",       href: "/settings/profile",          icon: "profile"   },
        ];
    }

    // ── Procurement Officer ──────────────────────────────────────────────────
    if (roles.includes("procurement_officer")) {
        return [
            { label: "Purchase Orders",  href: "/procurement/purchase-orders", icon: "purchase",  highlight: true },
            { label: "Receive Goods",    href: "/procurement/goods-receipt",             icon: "grn"        },
            { label: "Raw Materials",    href: "/inventory/materials",         icon: "material"   },
            { label: "Suppliers",        href: "/procurement/suppliers",       icon: "customer"   },
            { label: "Notifications",    href: "/notifications",               icon: "bell",      badge: stats?.unread_notifications },
            { label: "Reports",          href: "/reports",                     icon: "report"     },
        ];
    }

    // ── Production Manager ───────────────────────────────────────────────────
    if (roles.includes("production_manager")) {
        return [
            { label: "Production Orders", href: "/production/orders",   icon: "production", highlight: true },
            { label: "Work In Progress",  href: "/production/wip",      icon: "scissors"   },
            { label: "Quality Control",   href: "/production/qc",       icon: "quality"    },
            { label: "Calendar",          href: "/production/calendar", icon: "calendar"   },
            { label: "Messages",          href: "/comms",               icon: "message"    },
            { label: "Notifications",     href: "/notifications",       icon: "bell",       badge: stats?.unread_notifications },
        ];
    }

    // ── Outlet Manager ───────────────────────────────────────────────────────
    if (roles.includes("outlet_manager")) {
        return [
            { label: "Open POS",         href: "/pos",                     icon: "pos",      highlight: true },
            { label: "New Order",        href: "/sales/orders",            icon: "order"     },
            { label: "Stock Levels",     href: "/inventory/stock-levels",  icon: "box"       },
            { label: "Stock Transfers",  href: "/inventory/transfers",     icon: "transfer"  },
            { label: "View Approvals",   href: "/approvals",               icon: "check"     },
            { label: "Notifications",    href: "/notifications",           icon: "bell",     badge: stats?.unread_notifications },
        ];
    }

    // ── Admin / Super Admin (default) ────────────────────────────────────────
    return [
        { label: "New Order",            href: "/sales/orders",                icon: "order",     highlight: true },
        { label: "New Customer",         href: "/sales/customers",             icon: "customer"   },
        { label: "New Production Order", href: "/production",                  icon: "production" },
        { label: "View Approvals",       href: "/approvals",                   icon: "check",     badge: stats?.pending_payment_approvals },
        { label: "Stock Levels",         href: "/inventory/stock-levels",      icon: "box"        },
        { label: "Purchase Orders",      href: "/procurement/purchase-orders", icon: "clipboard"  },
        { label: "Shipments",            href: "/sales/shipments",             icon: "shipment"   },
        { label: "Reports",              href: "/reports",                     icon: "report"     },
    ];
}

// ── Quick-actions panel ───────────────────────────────────────────────────────

function QuickActionsPanel({ actions, canViewReports }: { actions: QuickAction[]; canViewReports: boolean }) {
    if (actions.length === 0 && !canViewReports) return null;
    return (
        <div className="card h-full overflow-hidden border border-[#eadfd5] shadow-sm">
            <div className="card-header flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 font-semibold text-sm text-surface-900"><svg aria-hidden="true" className="h-5 w-5 text-orange-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M13 2 4 14h7l-1 8 10-12h-7l0-8Z" /></svg>Quick Actions</h2>
                {canViewReports && <Link to="/reports" className="text-xs text-brand-500 hover:underline">Full reports →</Link>}
            </div>
            {/* Spacious targets wrap within their panel without clipping labels. */}
            <div className="card-body grid grid-cols-1 sm:grid-cols-2 gap-2">
                {actions.map(({ label, href, icon, badge, highlight }) => (
                    <Link key={href} to={href}
                        className={clsx(
                            "relative flex min-w-0 items-center gap-2.5 rounded-2xl border px-3 py-3 text-sm font-medium transition-colors group focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500",
                            highlight
                                ? "bg-brand-50 text-brand-700 border-brand-100 hover:bg-brand-100"
                                : "text-surface-700 border-line hover:bg-surface-50 hover:border-surface-200",
                        )}>
                        <span aria-hidden="true" className={clsx(
                            "w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-gradient-to-br from-white/80 to-transparent shadow-sm ring-1 ring-white/70 transition-colors",
                            highlight ? "bg-white text-brand-600" : "bg-surface-100 text-surface-600 group-hover:text-brand-500",
                        )}>
                            <QuickLinkIcon name={icon} />
                        </span>
                        {/* Wrap rather than truncate — "New Production Order" and
                            "View Approvals" were being clipped to "New Producti…". */}
                        <span className="flex-1 min-w-0 leading-tight">{label}</span>
                        {badge && badge > 0 ? (
                            <span className="min-w-[20px] h-5 px-1.5 bg-danger text-white text-2xs font-bold rounded-full flex items-center justify-center shrink-0">
                                {badge > 99 ? "99+" : badge}
                            </span>
                        ) : null}
                    </Link>
                ))}
            </div>
        </div>
    );
}

// ── Icons ─────────────────────────────────────────────────────────────────────

const p = { className: "w-5 h-5", fill: "none", viewBox: "0 0 24 24",
    stroke: "currentColor", strokeWidth: 1.75,
    strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

const ClipboardIcon = () => <svg {...p}><path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/></svg>;
const ClockIcon    = () => <svg {...p}><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>;
const CoinIcon     = () => <svg {...p}><ellipse cx="11" cy="7" rx="7" ry="3" fill="currentColor" fillOpacity=".12"/><path d="M4 7v4c0 1.7 3.1 3 7 3s7-1.3 7-3V7M4 11v4c0 1.7 3.1 3 7 3s7-1.3 7-3v-4M4 15v2c0 1.7 3.1 3 7 3s7-1.3 7-3v-2"/></svg>;
const BoxIcon      = () => <svg {...p}><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>;
const TruckIcon    = () => <svg {...p}><rect x="1" y="3" width="15" height="13" rx="1"/><path d="M16 8h4l3 5v4h-7V8z"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>;
