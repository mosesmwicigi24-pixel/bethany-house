import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import { get } from "@/api/client";
import {
    purchaseOrderApi, type BulkReceivedRow, type BulkSkippedRow, type PurchaseOrder,
} from "@/api/procurement";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { useToastStore } from "@/store/toast.store";
import { usePermissions } from "@/hooks/usePermissions";
import { defaultOutletId } from "@/lib/defaultOutlet";
import { MarkPaidModal } from "./BulkMarkPaid";

/**
 * Receive several purchase orders in one go (owner, 2026-11-30). Every order
 * that can still be received is listed; the ones ticked each have everything
 * still outstanding received into one place, with one goods-received note
 * per order. Receiving adds stock, so the confirm step says so.
 */

const RECEIVABLE = "approved,ordered,partially_received";

const money = (n: number | string | null | undefined, currency = "KES") =>
    `${currency} ${Number(n ?? 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const day = (iso: string | null | undefined) =>
    iso ? new Date(`${String(iso).slice(0, 10)}T12:00:00`).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" }) : "—";

/** Every receivable order, whatever page of the list it is on. */
async function receivableOrders(): Promise<PurchaseOrder[]> {
    const all: PurchaseOrder[] = [];
    for (let page = 1; page <= 20; page++) {
        const res = await purchaseOrderApi.list({ status: RECEIVABLE, per_page: 100, page, sort_by: "order_date", sort_order: "desc" });
        all.push(...(res.data ?? []));
        if (!res.meta || page >= res.meta.last_page) break;
    }
    return all;
}

const currencyOf = (o: PurchaseOrder) => (o.currency ?? o.currency_code ?? "KES") as string;
const totalOf = (o: PurchaseOrder) => Number((o as { total?: number }).total ?? (o as { total_amount?: number }).total_amount ?? 0);
const supplierIdOf = (o: PurchaseOrder) => Number((o as { supplier_id?: number }).supplier_id ?? o.supplier?.id ?? 0);

/** Selected order totals, one per currency — never a sum across currencies. */
function totals(rows: PurchaseOrder[]) {
    const by = new Map<string, number>();
    for (const r of rows) by.set(currencyOf(r), (by.get(currencyOf(r)) ?? 0) + totalOf(r));
    return [...by.entries()].sort(([a], [b]) => (a === "KES" ? -1 : b === "KES" ? 1 : a.localeCompare(b)));
}

export function ReceiveOrdersButton() {
    const [open, setOpen] = useState(false);
    return (
        <>
            <button onClick={() => setOpen(true)} className="btn-secondary btn-sm whitespace-nowrap">
                Receive orders
            </button>
            {open && <ReceiveOrdersModal onClose={() => setOpen(false)} />}
        </>
    );
}

export function ReceiveOrdersModal({ onClose, initialIds }: { onClose: () => void; initialIds?: number[] }) {
    const qc = useQueryClient();
    const toast = useToastStore();
    const { isSuperAdmin } = usePermissions();
    const { data: orders, isLoading } = useQuery({ queryKey: ["po-receivable-orders"], queryFn: receivableOrders });
    const { data: outletsData } = useQuery({
        queryKey: ["outlets-list"],
        queryFn: () => get<{ data: Array<{ id: number; name: string }> }>("/v1/admin/outlets"),
        staleTime: 60_000,
    });
    const outlets = outletsData?.data ?? [];

    const [picked, setPicked] = useState<Set<number>>(() => new Set(initialIds ?? []));
    const [supplier, setSupplier] = useState<number | "">("");
    const [step, setStep] = useState<"pick" | "confirm" | "done">("pick");
    const [place, setPlace] = useState<"default" | "warehouse" | number>("default");
    const [dateMode, setDateMode] = useState<"today" | "order_date">("today");
    const [notes, setNotes] = useState("");
    const [saving, setSaving] = useState(false);
    const [result, setResult] = useState<{ received: BulkReceivedRow[]; skipped: BulkSkippedRow[] } | null>(null);
    const [payOpen, setPayOpen] = useState(false);

    const list = useMemo(() => orders ?? [], [orders]);
    const suppliers = useMemo(() => {
        const m = new Map<number, string>();
        for (const o of list) m.set(supplierIdOf(o), o.supplier?.name ?? "—");
        return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    }, [list]);
    const shown = supplier === "" ? list : list.filter((o) => supplierIdOf(o) === supplier);
    const chosen = list.filter((o) => picked.has(o.id));
    const allShownPicked = shown.length > 0 && shown.every((o) => picked.has(o.id));

    // Sonalux House unless changed (lib/defaultOutlet).
    const outletId = place === "default" ? defaultOutletId(outlets) : place === "warehouse" ? null : place;
    const toWarehouse = place === "warehouse";
    const placeName = toWarehouse ? "Main Warehouse" : outlets.find((o) => o.id === outletId)?.name ?? "";
    const canSave = chosen.length > 0 && (toWarehouse || outletId !== null);

    const toggle = (id: number) =>
        setPicked((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    const toggleShown = () =>
        setPicked((prev) => {
            const next = new Set(prev);
            for (const o of shown) { if (allShownPicked) next.delete(o.id); else next.add(o.id); }
            return next;
        });

    const save = async () => {
        setSaving(true);
        try {
            const res = await purchaseOrderApi.receiveBulk({
                purchase_order_ids: chosen.map((o) => o.id),
                location_type: toWarehouse ? "warehouse" : "outlet",
                outlet_id: toWarehouse ? undefined : (outletId as number),
                date_mode: dateMode,
                notes: notes.trim() || undefined,
            });
            setResult(res);
            setStep("done");
            for (const key of ["po-receivable-orders", "purchase-orders", "purchase-order", "grn", "inventory", "stock-levels"]) {
                qc.invalidateQueries({ queryKey: [key] });
            }
            toast.success(res.message);
        } catch (e) {
            toast.error((e as { message?: string })?.message ?? "Could not receive the orders.");
        } finally {
            setSaving(false);
        }
    };

    const selectionLine = chosen.length === 0
        ? "Nothing ticked yet"
        : `${chosen.length} order${chosen.length === 1 ? "" : "s"} · ${totals(chosen).map(([c, v]) => money(v, c)).join(" + ")}`;

    if (payOpen && result) {
        return <MarkPaidModal onClose={onClose} initialIds={result.received.map((r) => r.id)} />;
    }

    return (
        <Modal
            open
            size="lg"
            onClose={onClose}
            title={step === "done" ? "Received" : step === "confirm" ? "Confirm receipt" : "Receive orders"}
            footer={
                step === "pick" ? (
                    <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="text-sm font-medium text-surface-700">{selectionLine}</p>
                        <div className="flex gap-2 sm:justify-end">
                            <button onClick={onClose} className="btn-secondary btn-sm flex-1 sm:flex-none">Cancel</button>
                            <button onClick={() => setStep("confirm")} disabled={chosen.length === 0} className="btn-primary btn-sm flex-1 sm:flex-none">
                                Continue
                            </button>
                        </div>
                    </div>
                ) : step === "confirm" ? (
                    <div className="flex w-full gap-2 sm:justify-end">
                        <button onClick={() => setStep("pick")} disabled={saving} className="btn-secondary btn-sm flex-1 sm:flex-none">Back</button>
                        <button onClick={() => void save()} disabled={saving || !canSave} className="btn-primary btn-sm flex-1 sm:flex-none">
                            {saving ? <Spinner size="xs" /> : `Receive ${chosen.length}`}
                        </button>
                    </div>
                ) : (
                    <div className="flex w-full flex-col gap-2 sm:flex-row sm:justify-end">
                        {isSuperAdmin && !!result?.received.length && (
                            <button onClick={() => setPayOpen(true)} className="btn-secondary btn-sm flex-1 sm:flex-none">
                                Mark these as paid
                            </button>
                        )}
                        <button onClick={onClose} className="btn-primary btn-sm flex-1 sm:flex-none">Done</button>
                    </div>
                )
            }
        >
            {isLoading || !orders ? (
                <div className="p-8 flex justify-center"><Spinner size="sm" /></div>
            ) : step === "pick" ? (
                <div className="p-4 sm:p-5 space-y-3">
                    {list.length === 0 ? (
                        <p className="py-6 text-center text-sm text-surface-500">No approved purchase order is waiting to be received.</p>
                    ) : (
                        <>
                            <p className="text-sm text-surface-600">
                                Tick the orders that have arrived. Everything still outstanding on each one is received.
                            </p>
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                                <label className="flex items-center gap-2 text-sm font-medium text-surface-800">
                                    <input type="checkbox" className="h-4 w-4" checked={allShownPicked} onChange={toggleShown} />
                                    Select all{supplier === "" ? "" : " from this supplier"} ({shown.length})
                                </label>
                                {suppliers.length > 1 && (
                                    <select
                                        className="input text-sm sm:w-56"
                                        value={supplier}
                                        onChange={(e) => setSupplier(e.target.value === "" ? "" : Number(e.target.value))}
                                        aria-label="Supplier"
                                    >
                                        <option value="">All suppliers</option>
                                        {suppliers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                                    </select>
                                )}
                            </div>
                            <ul className="divide-y divide-surface-100 rounded-xl border border-surface-200 max-h-[46vh] overflow-y-auto">
                                {shown.map((o) => (
                                    <li key={o.id}>
                                        <label className={clsx("flex cursor-pointer items-center gap-3 px-3 py-2.5", picked.has(o.id) && "bg-primary-50/60")}>
                                            <input type="checkbox" className="h-4 w-4 shrink-0" checked={picked.has(o.id)} onChange={() => toggle(o.id)} />
                                            <span className="min-w-0 flex-1">
                                                <span className="block truncate text-sm font-medium text-surface-800">{o.supplier?.name ?? "—"}</span>
                                                <span className="block truncate font-mono text-2xs text-surface-500">{o.po_number}</span>
                                                <span className="block text-2xs text-surface-500">
                                                    Ordered {day((o as { order_date?: string }).order_date ?? o.created_at)}
                                                    {o.status === "partially_received" ? " · part received" : ""}
                                                </span>
                                            </span>
                                            <span className="shrink-0 text-right">
                                                <span className="block text-sm font-semibold text-surface-800">{money(totalOf(o), currencyOf(o))}</span>
                                                <span className="block text-2xs text-surface-500">
                                                    {o.items?.length ?? 0} item{(o.items?.length ?? 0) === 1 ? "" : "s"}
                                                </span>
                                            </span>
                                        </label>
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                </div>
            ) : step === "confirm" ? (
                <div className="p-4 sm:p-5 space-y-4">
                    <div className="rounded-xl bg-surface-50 px-4 py-3">
                        <p className="text-2xs uppercase tracking-wide text-surface-500">You are receiving</p>
                        <p className="mt-0.5 text-base font-semibold text-surface-900">{selectionLine}</p>
                        <p className="mt-1 text-2xs text-surface-500">
                            This adds the goods to stock{placeName ? ` at ${placeName}` : ""} and sets each item's cost from its order. It does not record a payment.
                        </p>
                    </div>

                    <div>
                        <label className="label" htmlFor="bulk-place">Receive into</label>
                        <select
                            id="bulk-place" className="input"
                            value={toWarehouse ? "warehouse" : (outletId ?? "")}
                            onChange={(e) => setPlace(e.target.value === "warehouse" ? "warehouse" : Number(e.target.value))}
                        >
                            {outletId === null && !toWarehouse && <option value="">- Select outlet -</option>}
                            {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                            <option value="warehouse">Main Warehouse</option>
                        </select>
                    </div>

                    {isSuperAdmin && (
                        <fieldset>
                            <legend className="label">Date received</legend>
                            <div className="space-y-2">
                                <label className="flex items-start gap-2 text-sm text-surface-800">
                                    <input type="radio" className="mt-0.5" checked={dateMode === "today"} onChange={() => setDateMode("today")} />
                                    <span>Today</span>
                                </label>
                                <label className="flex items-start gap-2 text-sm text-surface-800">
                                    <input type="radio" className="mt-0.5" checked={dateMode === "order_date"} onChange={() => setDateMode("order_date")} />
                                    <span>
                                        Each order's own date
                                        <span className="block text-2xs text-surface-500">For orders that arrived before they were entered here.</span>
                                    </span>
                                </label>
                            </div>
                        </fieldset>
                    )}

                    <div>
                        <label className="label" htmlFor="bulk-recv-notes">Note (optional)</label>
                        <textarea id="bulk-recv-notes" className="input" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
                    </div>
                </div>
            ) : (
                <div className="p-4 sm:p-5 space-y-4">
                    <div className="rounded-xl bg-success-50 px-4 py-3">
                        <p className="text-base font-semibold text-success-700">
                            {result?.received.length ?? 0} order{result?.received.length === 1 ? "" : "s"} received
                        </p>
                        {placeName && <p className="mt-0.5 text-sm text-success-700">Into {placeName}</p>}
                    </div>
                    {!!result?.received.length && (
                        <ul className="divide-y divide-surface-100 rounded-xl border border-surface-200 max-h-[30vh] overflow-y-auto">
                            {result.received.map((r) => (
                                <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2">
                                    <span className="min-w-0 truncate font-mono text-2xs text-surface-600">{r.po_number}</span>
                                    <span className="shrink-0 text-2xs text-surface-500">{r.receipt_number} · {day(r.received_date)}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                    {!!result?.skipped.length && (
                        <div>
                            <p className="text-sm font-medium text-surface-800">{result.skipped.length} not received</p>
                            <ul className="mt-1.5 divide-y divide-surface-100 rounded-xl border border-surface-200">
                                {result.skipped.map((s) => (
                                    <li key={s.id} className="px-3 py-2">
                                        <p className="font-mono text-2xs text-surface-500">{s.po_number ?? `#${s.id}`}</p>
                                        <p className="text-sm text-surface-700">{s.reason}</p>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                    <p className="text-2xs text-surface-500">
                        A receipt entered in error is corrected on its goods-received note, or returned to the supplier.
                    </p>
                </div>
            )}
        </Modal>
    );
}
