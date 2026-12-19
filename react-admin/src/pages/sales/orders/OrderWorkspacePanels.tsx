import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ordersApi, type OrderActorProfile, type OrderWorkspace } from "@/api/orders";
import { AvatarImage } from "@/components/ui/AvatarImage";
import { Modal } from "@/components/ui/Modal";
import { formatMoney } from "@/lib/customerMoney";
import type { ApiError } from "@/types";

export function CorrectBillingModal({ orderId, workspace, onClose, onSaved }: {
    orderId: number; workspace: OrderWorkspace; onClose: () => void; onSaved: (message: string) => void;
}) {
    const [first, setFirst] = useState(workspace.billing.customer_first_name ?? "");
    const [last, setLast] = useState(workspace.billing.customer_last_name ?? "");
    const [phone, setPhone] = useState(workspace.billing.customer_phone ?? "");
    const [email, setEmail] = useState(workspace.billing.customer_email ?? "");
    const [reason, setReason] = useState("");
    const mutation = useMutation({
        mutationFn: () => ordersApi.correctBilling(orderId, {
            customer_first_name: first.trim(), customer_last_name: last.trim() || null,
            customer_phone: phone.trim() || null, customer_email: email.trim() || null,
            reason: reason.trim(), revision: workspace.billing_revision,
        }),
        onSuccess: ({ message }) => onSaved(message),
    });
    function submit(event: FormEvent) {
        event.preventDefault();
        if (!mutation.isPending && reason.trim().length >= 5) mutation.mutate();
    }
    return (
        <Modal open title="Edit customer details" onClose={onClose}>
            <form className="space-y-4 p-5" onSubmit={submit}>
                <p className="text-sm text-surface-600">Update the billing contact for this order. Issued documents and the linked sign-in account keep their original details.</p>
                <div className="grid gap-3 sm:grid-cols-2">
                    <label className="text-sm font-semibold">First name<input autoFocus required className="input mt-1" maxLength={100} value={first} onChange={e => setFirst(e.target.value)} /></label>
                    <label className="text-sm font-semibold">Last name<input className="input mt-1" maxLength={100} value={last} onChange={e => setLast(e.target.value)} /></label>
                    <label className="text-sm font-semibold">Phone<input className="input mt-1" type="tel" maxLength={30} value={phone} onChange={e => setPhone(e.target.value)} /></label>
                    <label className="text-sm font-semibold">Email<input className="input mt-1" type="email" maxLength={255} value={email} onChange={e => setEmail(e.target.value)} /></label>
                </div>
                <label className="block text-sm font-semibold">Reason<textarea required rows={2} minLength={5} maxLength={500} className="input mt-1" value={reason} onChange={e => setReason(e.target.value)} /></label>
                {mutation.error && <p role="alert" className="text-xs text-danger">{(mutation.error as ApiError).message}</p>}
                <div className="flex justify-end gap-2">
                    <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
                    <button type="submit" className="btn-primary" disabled={mutation.isPending || !first.trim() || reason.trim().length < 5}>
                        {mutation.isPending ? "Saving…" : "Save correction"}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

type TimelineEntry = {
    key: string;
    actor: string;
    action: string;
    date: string;
    details?: string | null;
    profile?: OrderActorProfile;
};

export function OrderActorAvatar({ name, profile }: { name: string; profile?: OrderActorProfile }) {
    const src = profile?.kind === "neema"
        ? import.meta.env.BASE_URL + "images/neema-favicon.png"
        : profile?.avatar_url;
    return <AvatarImage src={src} fallback={name.charAt(0).toUpperCase()} />;
}

const timelineDay = new Intl.DateTimeFormat("en-KE", { dateStyle: "medium", timeZone: "Africa/Nairobi" });
const timelineTime = new Intl.DateTimeFormat("en-KE", { hour: "numeric", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: "Africa/Nairobi" });

export function OrderTimeline({ entries, isLoading, onAudit }: {
    entries: TimelineEntry[]; isLoading: boolean; onAudit: () => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const today = timelineDay.format(new Date());
    const sorted = [...entries].filter(entry => Number.isFinite(Date.parse(entry.date)))
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    const groups = new Map<string, TimelineEntry[]>();
    for (const entry of expanded ? sorted : sorted.slice(0, 5)) {
        const day = timelineDay.format(new Date(entry.date));
        const group = groups.get(day) ?? [];
        group.push(entry);
        groups.set(day, group);
    }

    return (
        <section aria-label="Order history">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-xs font-extrabold uppercase tracking-wider text-surface-900">Order history</h2>
                <button type="button" onClick={onAudit} className="text-xs font-semibold text-brand-700 hover:underline">Audit log</button>
            </div>
            {!groups.size && <p className="mt-3 text-xs text-surface-500">{isLoading ? "Loading order history…" : "No activity recorded."}</p>}
            {[...groups].map(([day, group]) => (
                <div className="mt-4" key={day}>
                    <p className="mb-2 text-xs font-semibold text-surface-600">{day === today ? `Today · ${day}` : day}</p>
                    <ol className="receipt-timeline">
                        {group.map(entry => (
                            <li className="receipt-timeline-event" key={entry.key} data-tone={
                                entry.key.startsWith("status-") ? "status"
                                    : /payment|refund|deposit/i.test(entry.action) ? "payment"
                                    : /customer|billing/i.test(entry.action) ? "customer"
                                    : entry.actor === "System" ? "system" : "note"
                            }>
                                <span className="receipt-timeline-node" aria-hidden="true">
                                    <OrderActorAvatar name={entry.actor} profile={entry.profile} />
                                </span>
                                <div className="receipt-timeline-content">
                                    <p className="receipt-timeline-description">{entry.action}</p>
                                    <p className="receipt-timeline-actor">{entry.actor}</p>
                                    <time dateTime={entry.date} title={day} className="receipt-timeline-time">{timelineTime.format(new Date(entry.date))}</time>
                                    {entry.details && <p className="receipt-timeline-details text-2xs text-surface-600">{entry.details}</p>}
                                </div>
                            </li>
                        ))}
                    </ol>
                </div>
            ))}
            {sorted.length > 5 && (
                <button type="button" className="mt-2 text-xs font-semibold text-brand-700 hover:underline"
                    aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
                    {expanded ? "Show recent events" : `Show earlier events (${sorted.length})`}
                </button>
            )}
        </section>
    );
}

export function CustomerPurchases({ purchases, page, onPage, isLoading, isError }: {
    purchases?: OrderWorkspace["purchases"]; page: number; onPage: (n: number) => void; isLoading: boolean; isError: boolean;
}) {
    if (purchases === null) return null;
    return (
        <section className="receipt-purchases" aria-label="Customer purchases">
            <h2 className="text-xs font-extrabold uppercase tracking-wider text-surface-900">Customer purchases</h2>
            {isLoading && <p className="mt-3 text-xs text-surface-500">Loading purchases…</p>}
            {isError && <p className="mt-3 text-xs text-danger">Purchase history is temporarily unavailable.</p>}
            {purchases && (purchases.total ? <>
                <p className="mt-1 text-2xs text-surface-500">{purchases.total} earlier {purchases.total === 1 ? "purchase" : "purchases"}</p>
                <ul className="mt-2 divide-y divide-line">
                    {purchases.data.map(purchase => (
                        <li key={purchase.id} className="py-3 space-y-1">
                            <div className="flex items-start justify-between gap-2 flex-wrap">
                                {purchase.can_open
                                    ? <Link to={`/sales/orders/${purchase.id}`} className="text-xs font-bold text-brand-700 hover:underline break-all">{purchase.number}</Link>
                                    : <span className="text-xs font-semibold text-surface-700 break-all">{purchase.number}</span>}
                                <time className="text-2xs text-surface-500" dateTime={purchase.created_at}>{new Date(purchase.created_at).toLocaleDateString("en-KE", { dateStyle: "medium" })}</time>
                            </div>
                            <div className="receipt-purchase-summary">
                                <div className="min-w-0 text-2xs text-surface-700">
                                    {purchase.items.map((item, index) => <p key={index}>{item.quantity} × {item.name}</p>)}
                                    {purchase.more_items > 0 && <p className="text-surface-500">+{purchase.more_items} more items</p>}
                                    {!purchase.items.length && <p>Item details unavailable</p>}
                                </div>
                                <p className="whitespace-nowrap text-xs font-bold tabular-nums text-surface-900">{formatMoney(Number(purchase.amount), purchase.currency)}</p>
                            </div>
                        </li>
                    ))}
                </ul>
                {purchases.last_page > 1 && <nav aria-label="Purchase history pages" className="flex items-center justify-between gap-2 border-t border-line pt-2">
                    <button type="button" className="btn-secondary btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Newer</button>
                    <span className="text-2xs text-surface-600">{page} / {purchases.last_page}</span>
                    <button type="button" className="btn-secondary btn-sm" disabled={page >= purchases.last_page} onClick={() => onPage(page + 1)}>Older</button>
                </nav>}
            </> : <p className="mt-3 text-xs text-surface-500">No earlier purchases in your scope.</p>)}
        </section>
    );
}
