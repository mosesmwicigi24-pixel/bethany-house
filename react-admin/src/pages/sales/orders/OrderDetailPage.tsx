import { useState, useRef, useEffect, useCallback } from "react";
import { useParams, useNavigate, Link, Navigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import { ordersApi } from "@/api/orders";
import { get, post } from "@/api/client";
import type { Order, OrderStatus, OrderPayment, OrderShippingMethod, OrderStatusHistory } from "@/api/orders";
import { productsApi, type ProductListItem } from "@/api/products";
import { paymentMethodsApi } from "@/api/setup";
import type { PaymentMethodSetup } from "@/types/setup";
import { useToastStore } from "@/store/toast.store";
import { usePermissions } from "@/hooks/usePermissions";
import { Spinner } from "@/components/ui/Spinner";
import { Modal } from "@/components/ui/Modal";
import type { ApiError } from "@/types";
import { ShipmentSection } from "@/components/orders/ShipmentSection";
import { usePdfDownload, saveFile } from "@/hooks/usePdfDownload";
import { useCustomerSearchTerm } from "@/hooks/useCustomerSearchTerm";
import { channelApi, type Channel, type ChannelMessage, type LinkedEntity, type EntitySearchResult } from "@/api/channels";
import { parseBodyToNodes } from "@/pages/comms/CommsHub";
import { commentApi, type MentionUser } from "@/api/comments";
import { subscribeToChannel, getEcho } from "@/lib/echo";
import { neemaChatUrl, neemaCallsUrl, chatChannelLabel } from "@/lib/neema";
import { useAuthStore } from "@/store/auth.store";
import { discountCapHint, maxDiscountAmount, useDiscountCap } from "@/lib/discountCap";
import { RecordHistory } from "@/components/audit/AuditParts";
import { PendingChanges, NeedsApprovalHint, PROPOSALS_QUERY_KEY } from "@/components/approvals/PendingChanges";
import { CorrectPaymentModal, OrderDocumentHistory } from "@/components/documents/SalesRevisions";
import { formatAmount, formatMoney } from "@/lib/customerMoney";
import { ReceiptTerms } from "@/lib/customerTerms";
import { MaterialSourcingFields, defaultChoices, hasProblem, toPayload, split as splitSource, type MaterialNeed, type SourceChoices } from "@/components/production/MaterialSourcing";
import { exactOrderCurrencyPrice, orderItemPriceDecision, orderItemUnitPricePayload, stagedOrderItemPriceDecision } from "@/lib/orderItemPrice";
import { orderChannel } from "@/components/orders/OrderRow";
import { receiptPaymentMethod, paymentRowStatus, paymentRowAccessibleStatus, receiptApprovalLabel } from "@/lib/receiptPaymentMethod";
import "./OrderDetailReceipt.css";

// ── Constants ─────────────────────────────────────────────────────────────────

type ReceiptOrderPayment = OrderPayment & {
    removed_at?: string | null;
    removed_reason?: string | null;
    received_after_cancel_at?: string | null;
    order_currency_code?: string | null;
    order_amount?: number;
};

/** A neutral icon for legacy orders whose channel cannot be resolved here. */
function ReceiptChannelIcon({ kind }: { kind: string }) {
    const common = { className: "w-3.5 h-3.5 text-surface-400", fill: "none", viewBox: "0 0 24 24", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true as const };
    if (kind === "till") return <svg {...common}><path d="M3 9l1.5-5h15L21 9M3 9v11h18V9M3 9h18M9 20v-6h6v6"/></svg>;
    if (["chat", "whatsapp", "messenger", "instagram"].includes(kind)) return <svg {...common}><path d="M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z"/></svg>;
    if (kind === "quoted") return <svg {...common}><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5zM14 3v5h5M9 13h6M9 17h4"/></svg>;
    if (kind === "unknown") return <svg {...common}><circle cx="12" cy="12" r="9"/><path d="M9.8 9.5a2.3 2.3 0 114 1.6c-.9.8-1.8 1.2-1.8 2.4M12 17h.01"/></svg>;
    return <svg {...common}><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/></svg>;
}

const STATUS_FLOW: Record<string, { label: string; next: OrderStatus[]; color: string; description?: string }> = {
    // ── Status definitions ───────────────────────────────────────────────────
    //
    // pending     - order exists, no payment received yet.
    //
    // processing  - order is partially paid, has a deposit, or has a payment
    //               awaiting admin approval. Not fully confirmed yet.
    //               Shipments CANNOT be created; the order is not fully sorted.
    //
    // confirmed   - order is FULLY PAID and all payments have been approved.
    //               Staff have verified the order is good to fulfil.
    //               Shipments CAN be created from this status.
    //               This is the normal automatic state after full payment clears.
    //
    // shipped     - a shipment record has been created and goods are dispatched.
    //
    // delivered   - customer has received the goods (courier confirms delivery).
    //
    // completed   - the full lifecycle is done: paid + fulfilled + delivered/
    //               handed over. Set EXPLICITLY by staff - never auto-assigned
    //               by a payment event. For POS walk-in sales this is set once
    //               the cashier hands over the item. For delivery orders it
    //               follows "delivered".
    //
    // cancelled   - voided before fulfilment. Inventory is restocked.
    // refunded    - money returned to customer post-payment.
    pending:    {
        label:       "Pending",
        next:        ["processing", "confirmed", "cancelled"],
        color:       "text-warning",
        description: "Awaiting payment",
    },
    processing: {
        label:       "Processing",
        next:        ["confirmed", "cancelled"],
        color:       "text-brand-600",
        description: "Partial payment / deposit received - not yet fully confirmed",
    },
    confirmed:  {
        label:       "Confirmed",
        next:        ["shipped", "completed", "cancelled"],
        color:       "text-info-600",
        description: "Fully paid - ready to ship or hand over",
    },
    shipped:    {
        label:       "Shipped",
        next:        ["delivered", "completed"],
        color:       "text-accent-600",
        description: "Goods dispatched to customer",
    },
    delivered:  {
        label:       "Delivered",
        next:        ["completed"],
        color:       "text-info-600",
        description: "Customer received the order",
    },
    completed:  {
        label:       "Completed",
        next:        ["refunded"],
        color:       "text-success",
        description: "Order fully closed - paid and fulfilled",
    },
    cancelled:  { label: "Cancelled", next: [],           color: "text-danger"      },
    refunded:   { label: "Refunded",  next: [],           color: "text-surface-500" },
    voided:     { label: "Voided",    next: [],           color: "text-surface-500" },
};

// Only confirmed (and already-shipped) orders can have shipments created.
// processing = not fully paid yet; cannot ship until payment is fully sorted.
const SHIPPABLE_STATUSES = ["confirmed", "shipped"];

const STATUS_COLORS: Record<string, string> = {
    pending:    "bg-warning-light text-warning-dark",
    processing: "bg-brand-50 text-brand-700",
    confirmed:  "bg-info-50 text-info-700",
    shipped:    "bg-accent-50 text-accent-700",
    delivered:  "bg-success-200 text-success-900",
    completed:  "bg-success-light text-success-dark",
    cancelled:  "bg-danger-light text-danger",
    refunded:   "bg-surface-100 text-surface-500",
    voided:     "bg-surface-100 text-surface-500",
};

// "KES 4,500" — cents only when there are some (lib/customerMoney).
const fmt = (n: number | null | undefined, cc = "KES") => formatMoney(n, cc);

// ── M-Pesa receipt verification in flight ─────────────────────────────────
// Verify-with-receipt asks Safaricom and answers 202; Safaricom's answer comes
// back to the hub, which settles the payment or records why not on
// payment.provider_response.mpesa_verification. The page polls while waiting.
type MpesaVerification = { state?: string; receipt?: string; message?: string; requested_at?: string };
const MPESA_WAIT_MS = 10 * 60 * 1000; // Safaricom answers or times out well within this
const mpesaVerification = (p: any): MpesaVerification | null => {
    const v = p?.provider_response?.mpesa_verification;
    return v && typeof v === "object" ? v : null;
};
const isAwaitingSafaricom = (p: any): boolean => {
    const v = mpesaVerification(p);
    if (!v || v.state !== "pending" || p?.status !== "pending") return false;
    const at = v.requested_at ? Date.parse(v.requested_at) : NaN;
    return !Number.isNaN(at) && Date.now() - at < MPESA_WAIT_MS;
};

const PaymentMethodIcon = ({ method, className = "w-4 h-4" }: { method?: string; className?: string }) => {
    const s = { className, fill: "none" as const, viewBox: "0 0 24 24", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
    const icon = receiptPaymentMethod(method).icon;
    if (icon === "cash")  return <svg {...s}><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/></svg>;
    if (icon === "phone") return <svg {...s}><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>;
    if (icon === "card")  return <svg {...s}><rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg>;
    if (icon === "bank")  return <svg {...s} aria-hidden="true"><path d="M3 10l9-6 9 6M4 10h16M5 10v8m4-8v8m6-8v8m4-8v8M3 20h18"/></svg>;
    return <svg {...s}><path d="M3 7h15a3 3 0 013 3v7a3 3 0 01-3 3H6a3 3 0 01-3-3V7z"/><path d="M3 7l2-3h11l2 3M16 13.5h.01"/></svg>;
};

// ── More Actions Dropdown ─────────────────────────────────────────────────────

interface MoreActionItem {
    id: string;
    icon: React.ReactNode;
    label: string;
    onClick: () => void;
    group: "Documents" | "Order activity" | "Order management";
    danger?: boolean;
    disabled?: boolean;
}

function MoreActionsMenu({ items }: { items: MoreActionItem[] }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);

    // Close on outside click
    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        };
        const keyHandler = (e: KeyboardEvent) => {
            if (e.key === "Escape" && open) {
                setOpen(false);
                ref.current?.querySelector("button")?.focus();
            }
        };
        document.addEventListener("mousedown", handler);
        document.addEventListener("keydown", keyHandler);
        return () => {
            document.removeEventListener("mousedown", handler);
            document.removeEventListener("keydown", keyHandler);
        };
    }, [open]);

    if (items.length === 0) return null;

    return (
        <div className="relative ml-auto" ref={ref}>
            <button
                onClick={() => setOpen(v => !v)}
                className={clsx(
                    "btn-secondary btn-sm gap-1.5 px-3 sm:px-5 min-h-[44px]",
                    open && "bg-surface-100 border-surface-300"
                )}
                title="More actions"
                aria-expanded={open}
            >
                More
                <svg className={clsx("w-3.5 h-3.5 transition-transform", open && "rotate-180")} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5"/>
                </svg>
            </button>

            {open && (
                <div className="absolute right-0 top-full mt-1.5 z-50 w-60 max-w-[calc(100vw-2rem)] bg-white rounded-xl shadow-lg border border-surface-200 py-1 animate-fade-in">
                    {(["Documents", "Order activity", "Order management"] as const).map(group => {
                        const groupItems = items.filter(item => item.group === group);
                        if (!groupItems.length) return null;
                        return (
                            <div key={group} className="py-1 first:pt-0 border-t first:border-t-0 border-surface-100">
                                <p className="px-3 pt-2 pb-1 text-2xs font-bold uppercase tracking-widest text-surface-400">{group}</p>
                                {groupItems.map(item => (
                                    <button
                                        key={item.id}
                                        disabled={item.disabled}
                                        onClick={() => { item.onClick(); setOpen(false); }}
                                        className={clsx(
                                            "w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium transition-colors text-left disabled:opacity-40",
                                            item.danger ? "text-danger hover:bg-danger-light" : "text-surface-700 hover:bg-surface-50"
                                        )}
                                    >
                                        <span className={clsx("shrink-0", item.danger ? "text-danger" : "text-surface-400")}>
                                            {item.icon}
                                        </span>
                                        {item.label}
                                    </button>
                                ))}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

// ── Line-item editing ─────────────────────────────────────────────────────────
//
// A staged edit of the order's lines. Nothing here computes money: the row
// shows what the line WILL be, and every figure that follows from it — subtotal,
// tax, total, balance — is redrawn from the server's response after Update.
// See OrderLineEditor on the backend for why that is not negotiable.

interface DraftLine {
    /** Stable React key; survives re-ordering and un-saved rows. */
    key:                 string;
    /** Present for a line that already exists on the order. */
    id?:                 number;
    product_id?:         number;
    product_variant_id?: number | null;
    product_name:        string;
    variant_name?:       string | null;
    sku?:                string | null;
    quantity:            number;
    unit_price:          number;
    discount_amount:     number;
    /** Percentage, display only — the server recomputes the actual tax. */
    tax_rate?:           number;
    production_order_id?: number | null;
    isNew?:              boolean;
    /** A new line may use the server's current catalogue price in order currency. */
    useCataloguePrice?:  boolean;
    /** No exact-currency preview is available until the server resolves it. */
    pricePending?:       boolean;
    cataloguePreview?:   number | null;
    unitPriceText?:      string;
    unitPriceInvalid?:   boolean;
}

const toDraftLine = (item: any): DraftLine => ({
    key:                 `existing-${item.id}`,
    id:                  item.id,
    product_id:          item.product_id,
    product_variant_id:  item.product_variant_id ?? null,
    product_name:        item.product_name,
    variant_name:        item.variant_name,
    sku:                 item.sku,
    quantity:            Number(item.quantity ?? 1),
    unit_price:          Number(item.unit_price ?? 0),
    discount_amount:     Number(item.discount_amount ?? 0),
    tax_rate:            Number(item.tax_rate ?? 0),
    production_order_id: item.production_order_id ?? null,
});

/** Net-of-discount value of a staged line, before tax. Preview only. */
const draftLineNet = (l: DraftLine) => l.unit_price * l.quantity - l.discount_amount;

/** The ⋯ menu on a line: Edit and Delete. */
function LineActionsMenu({ onEdit, onDelete, disabled, disabledHint }: {
    onEdit: () => void; onDelete: () => void; disabled?: boolean; disabledHint?: string;
}) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener("mousedown", handler);
        return () => document.removeEventListener("mousedown", handler);
    }, []);

    return (
        <div className="relative" ref={ref}>
            <button
                onClick={() => setOpen(v => !v)}
                disabled={disabled}
                title={disabled ? disabledHint : "Line actions"}
                aria-label="Line actions"
                className={clsx(
                    "w-6 h-6 rounded-md flex items-center justify-center transition-colors",
                    disabled
                        ? "text-surface-200 cursor-not-allowed"
                        : "text-surface-400 hover:text-surface-700 hover:bg-surface-100",
                    open && "bg-surface-100 text-surface-700",
                )}
            >
                <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                    <circle cx="10" cy="4" r="1.5" /><circle cx="10" cy="10" r="1.5" /><circle cx="10" cy="16" r="1.5" />
                </svg>
            </button>
            {open && (
                <div className="absolute right-0 top-full mt-1 z-50 w-36 bg-white rounded-lg shadow-lg border border-surface-200 py-1">
                    <button
                        onClick={() => { onEdit(); setOpen(false); }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-surface-700 hover:bg-surface-50 text-left"
                    >
                        <svg className="w-3.5 h-3.5 text-surface-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z" /></svg>
                        Edit
                    </button>
                    <button
                        onClick={() => { onDelete(); setOpen(false); }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger-light text-left"
                    >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" /></svg>
                        Delete
                    </button>
                </div>
            )}
        </div>
    );
}

/**
 * Product picker for "Add item". Uses the admin catalogue search (products.view)
 * rather than the POS search, so line editing does not silently require POS
 * access. Variable products ask for the variant before the line can be added.
 */
function AddItemModal({ currency, onAdd, onClose }: {
    currency: string;
    onAdd: (line: DraftLine) => void;
    onClose: () => void;
}) {
    const [term, setTerm]       = useState("");
    const [picked, setPicked]   = useState<ProductListItem | null>(null);
    const [variantId, setVariantId] = useState<number | null>(null);
    const [qty, setQty]         = useState(1);
    const [price, setPrice]     = useState("");

    const results = useQuery({
        queryKey: ["order-line-product-search", term],
        queryFn:  () => productsApi.search(term, 20),
        enabled:  term.trim().length >= 2,
    });

    // The full record includes currency-specific product and variant rows.
    const detail = useQuery({
        queryKey: ["order-line-product", picked?.id],
        queryFn:  () => productsApi.get(picked!.id),
        enabled:  !!picked,
    });

    const variants = detail.data?.product?.variants ?? [];
    const variant  = variants.find(v => v.id === variantId) ?? null;

    const needsVariant = !!picked && (picked.variants_count ?? 0) > 0;
    const suggestedPrice = needsVariant
        ? exactOrderCurrencyPrice(variant?.prices, currency)
        : exactOrderCurrencyPrice(detail.data?.product?.prices, currency)
            ?? exactOrderCurrencyPrice(picked?.base_price ? [picked.base_price] : undefined, currency);
    const priceDecision = orderItemPriceDecision(price, suggestedPrice);
    const ready = !!picked && (!needsVariant || !!variant) && qty >= 1 && priceDecision !== null;

    const choose = (p: ProductListItem) => {
        setPicked(p);
        setVariantId(null);
        setPrice("");
    };

    return (
        <Modal open title="Add an item" onClose={onClose} size="lg">
            <div className="space-y-4">
                {!picked ? (
                    <>
                        <input
                            autoFocus
                            value={term}
                            onChange={e => setTerm(e.target.value)}
                            placeholder="Search the catalogue by name or SKU…"
                            className="w-full text-sm border border-line rounded-lg px-3 py-2 focus:outline-none focus:border-brand-500"
                        />
                        <div className="max-h-72 overflow-y-auto rounded-lg border border-line divide-y divide-line">
                            {term.trim().length < 2 && (
                                <p className="text-xs text-surface-400 p-4 text-center">Type at least two characters.</p>
                            )}
                            {results.isFetching && <p className="text-xs text-surface-400 p-4 text-center">Searching…</p>}
                            {!results.isFetching && term.trim().length >= 2 && (results.data?.data ?? []).length === 0 && (
                                <p className="text-xs text-surface-400 p-4 text-center">Nothing matched.</p>
                            )}
                            {(results.data?.data ?? []).map(p => (
                                <button
                                    key={p.id}
                                    onClick={() => choose(p)}
                                    className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-surface-50 text-left"
                                >
                                    {p.primary_image?.image_url && (
                                        <img src={p.primary_image.image_url} alt="" className="w-9 h-9 rounded-lg object-contain bg-surface-100 border border-line shrink-0" />
                                    )}
                                    <span className="min-w-0 flex-1">
                                        <span className="block text-xs font-semibold text-surface-900 truncate">
                                            {p.en_translation?.name ?? p.sku}
                                        </span>
                                        <span className="block text-2xs text-surface-400 font-mono">{p.sku}</span>
                                    </span>
                                    <span className="text-xs tabular-nums text-surface-600 shrink-0">
                                        {exactOrderCurrencyPrice(p.base_price ? [p.base_price] : undefined, currency) !== null
                                            ? fmt(exactOrderCurrencyPrice([p.base_price!], currency)!, "") : "—"}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </>
                ) : (
                    <>
                        <div className="flex items-center justify-between rounded-lg bg-surface-50 border border-line px-3 py-2">
                            <div className="min-w-0">
                                <p className="text-xs font-semibold text-surface-900 truncate">{picked.en_translation?.name ?? picked.sku}</p>
                                <p className="text-2xs text-surface-400 font-mono">{picked.sku}</p>
                            </div>
                            <button onClick={() => setPicked(null)} className="text-2xs text-brand-600 hover:underline shrink-0 ml-3">change</button>
                        </div>

                        {needsVariant && (
                            <label className="block">
                                <span className="text-2xs font-bold text-surface-500 uppercase tracking-widest">Variant</span>
                                <select
                                    value={variantId ?? ""}
                                    onChange={e => {
                                        const id = e.target.value ? Number(e.target.value) : null;
                                        setVariantId(id);
                                        setPrice("");
                                    }}
                                    className="mt-1 w-full text-sm border border-line rounded-lg px-3 py-2 focus:outline-none focus:border-brand-500"
                                >
                                    <option value="">{detail.isFetching ? "Loading variants…" : "Choose a variant"}</option>
                                    {variants.map(v => (
                                        <option key={v.id} value={v.id}>{v.variant_name} · {v.sku}</option>
                                    ))}
                                </select>
                            </label>
                        )}
                        {needsVariant && detail.isError && (
                            <p role="alert" className="text-xs text-danger">Could not load variants. Please try again.</p>
                        )}

                        <div className="grid grid-cols-2 gap-3">
                            <label className="block">
                                <span className="text-2xs font-bold text-surface-500 uppercase tracking-widest">Quantity</span>
                                <input
                                    type="number" min={1} step={1} value={qty}
                                    onChange={e => setQty(Math.max(1, Number(e.target.value) || 1))}
                                    className="mt-1 w-full text-sm border border-line rounded-lg px-3 py-2 text-right tabular-nums focus:outline-none focus:border-brand-500"
                                />
                            </label>
                            <label className="block">
                                <span className="text-2xs font-bold text-surface-500 uppercase tracking-widest">Unit price ({currency})</span>
                                <input
                                    type="number" min={0} step="0.01"
                                    value={price} placeholder={suggestedPrice === null ? "Calculated on update" : String(suggestedPrice)}
                                    onChange={e => setPrice(e.target.value)}
                                    className="mt-1 w-full text-sm border border-line rounded-lg px-3 py-2 text-right tabular-nums focus:outline-none focus:border-brand-500"
                                />
                            </label>
                        </div>
                        <p className="text-2xs text-surface-400">
                            Leave the price blank to use the catalogue price in {currency}; it is confirmed by the server when you press Update. Enter a value only to set a manual price.
                        </p>
                        {priceDecision === null && <p role="alert" className="text-xs text-danger">Enter a valid price of zero or more.</p>}
                        <p className="text-2xs text-surface-400">
                            Tax is applied by the server at this product's rate. The order total is recalculated when you press Update.
                        </p>
                    </>
                )}
            </div>

            <div className="flex justify-end gap-2 mt-5 pt-4 border-t border-line">
                <button onClick={onClose} className="btn-secondary btn-sm">Cancel</button>
                <button
                    disabled={!ready}
                    onClick={() => {
                        if (!picked || !priceDecision) return;
                        onAdd({
                            key:                `new-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                            product_id:         picked.id,
                            product_variant_id: variantId,
                            product_name:       picked.en_translation?.name ?? picked.sku,
                            variant_name:       variant?.variant_name ?? null,
                            sku:                variant?.sku ?? picked.sku,
                            quantity:           qty,
                            unit_price:         priceDecision.unitPrice,
                            useCataloguePrice:  priceDecision.useCataloguePrice,
                            pricePending:       priceDecision.pricePending,
                            cataloguePreview:   suggestedPrice,
                            discount_amount:    0,
                            isNew:              true,
                        });
                        onClose();
                    }}
                    className="btn-primary btn-sm disabled:opacity-40"
                >
                    Add to order
                </button>
            </div>
        </Modal>
    );
}

function Section({ title, children, action }: {
    title: string; children: React.ReactNode; action?: React.ReactNode;
}) {
    return (
        <div className="card overflow-hidden">
            <div className="card-header flex items-center justify-between">
                <h3 className="font-semibold text-sm text-surface-900">{title}</h3>
                {action}
            </div>
            <div className="card-body">{children}</div>
        </div>
    );
}

function InfoRow({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
    return (
        <div className="flex items-start justify-between py-1.5 text-xs border-b border-surface-50 last:border-0">
            <span className="text-surface-500 shrink-0 w-36">{label}</span>
            <span className={clsx("font-medium text-surface-900 text-right", mono && "font-mono")}>{value}</span>
        </div>
    );
}

// ── Status Update Modal ───────────────────────────────────────────────────────

function StatusUpdateModal({ order, targetStatus, onClose, onUpdated }: {
    order: Order; targetStatus: OrderStatus; onClose: () => void; onUpdated: () => void;
}) {
    const toast = useToastStore();
    const nextStatuses = STATUS_FLOW[order.status]?.next ?? [];
    const status = targetStatus;
    const validTransition = nextStatuses.includes(status);
    const [tracking, setTracking] = useState(order.tracking_number ?? "");
    const [notes, setNotes]     = useState("");

    // Derived warning flags
    const hasPendingProduction = (order as any).production_orders?.some(
        (po: any) => !["completed", "cancelled"].includes(po.status)
    );
    const totalPaid = (order as any).payments
        ?.filter((p: any) => p.status === "paid")
        .reduce((s: number, p: any) => s + countedNet(p), 0) ?? 0;
    const hasUnpaidBalance = totalPaid < (order.total_amount ?? 0) - 0.01;

    // Payments that are pending admin approval block all order progression
    const pendingApprovalPayments = ((order as any).payments ?? []).filter(
        (p: any) => p.requires_approval && p.approval_status === "pending_review"
    );
    const hasPendingApproval = pendingApprovalPayments.length > 0;

    const progressingStatuses = ["completed", "shipped", "delivered", "processing", "confirmed"];
    const blockedByApproval    = hasPendingApproval && progressingStatuses.includes(status);
    const blockedByProduction  = hasPendingProduction && ["completed", "shipped", "delivered"].includes(status);
    const blockedByPayment     = hasUnpaidBalance && !hasPendingApproval && ["completed", "shipped", "delivered"].includes(status);
    const isBlocked = !validTransition || blockedByApproval || blockedByProduction || blockedByPayment;

    const mutation = useMutation({
        mutationFn: () => ordersApi.updateStatus(order.id, {
            status, tracking_number: tracking || undefined, notes: notes || undefined,
        }),
        onSuccess: () => { toast.success("Status updated"); onUpdated(); onClose(); },
        onError:   (e: ApiError) => toast.error(e.message),
    });

    return (
        <Modal open title={`Mark as ${STATUS_FLOW[status]?.label ?? status}`} onClose={onClose}>
            <div className="space-y-4 p-5">
                <p className="text-sm text-surface-700">Change this order from <strong>{STATUS_FLOW[order.status]?.label ?? order.status}</strong> to <strong>{STATUS_FLOW[status]?.label ?? status}</strong>?</p>

                {!validTransition && (
                    <div role="alert" className="rounded-xl bg-warning-light border border-warning/30 px-4 py-3 text-xs text-warning-dark">
                        This status change is no longer available. Close this dialog and review the current order status.
                    </div>
                )}
                {status === "refunded" && (
                    <div role="alert" className="rounded-xl bg-warning-light border border-warning/30 px-4 py-3 text-xs text-warning-dark">
                        This changes the order status but does not record a refund or send money to the customer. The order-level Record refund action will no longer be available once this order is marked Refunded. Record any required refund first.
                    </div>
                )}
                {status === "cancelled" && (
                    <div className="rounded-xl bg-warning-light border border-warning/30 px-4 py-3 text-xs text-warning-dark">
                        Cancelling the order returns stock held for it, when applicable.
                    </div>
                )}

                {/* Contextual warnings */}
                {blockedByApproval && (
                    <div className="rounded-xl bg-amber-50 border border-amber-300 px-4 py-3 text-xs text-amber-900">
                        <p className="font-semibold">⏳ Payments awaiting approval</p>
                        <p className="mt-0.5">
                            This order has {pendingApprovalPayments.length} payment{pendingApprovalPayments.length > 1 ? "s" : ""} pending admin approval.
                            The order cannot be advanced until all payments are reviewed and approved or rejected.
                        </p>
                        <Link to="/approvals" className="mt-1.5 inline-block text-amber-800 font-semibold underline underline-offset-2">
                            Go to Approvals queue →
                        </Link>
                    </div>
                )}
                {blockedByProduction && !blockedByApproval && (
                    <div className="rounded-xl bg-warning-light border border-warning/30 px-4 py-3 text-xs text-warning-dark">
                        <p className="font-semibold">⚠ Pending production orders</p>
                        <p className="mt-0.5">This order has production orders that are not yet completed.
                        You cannot mark it as {STATUS_FLOW[status]?.label} until all production is finished.</p>
                    </div>
                )}
                {blockedByPayment && !blockedByProduction && (
                    <div className="rounded-xl bg-warning-light border border-warning/30 px-4 py-3 text-xs text-warning-dark">
                        <p className="font-semibold">⚠ Outstanding balance</p>
                        <p className="mt-0.5">This order has not been fully paid.
                        Collect the remaining balance before marking it as {STATUS_FLOW[status]?.label}.</p>
                    </div>
                )}

                {status === "shipped" && (
                    <div>
                        <label className="label">Tracking Number</label>
                        <input type="text" value={tracking} onChange={(e) => setTracking(e.target.value)}
                            className="input" placeholder="e.g. KE123456789" />
                    </div>
                )}
                <div>
                    <label className="label">Note <span className="text-surface-400">(optional)</span></label>
                    <textarea value={notes} onChange={(e) => setNotes(e.target.value)}
                        className="input resize-none" rows={2} placeholder="Reason for status change…" />
                </div>
                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button
                        onClick={() => mutation.mutate()}
                        disabled={mutation.isPending || isBlocked}
                        className="btn-primary flex-1 disabled:opacity-50 disabled:cursor-not-allowed">
                        {mutation.isPending ? "Updating…" : `Mark as ${STATUS_FLOW[status]?.label ?? status}`}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

// ── Refund Modal ──────────────────────────────────────────────────────────────

// ── Void Order Modal ─────────────────────────────────────────────────────────

function VoidOrderModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const [reason, setReason] = useState("");

    const mutation = useMutation({
        mutationFn: () => ordersApi.voidOrder(order.id, reason),
        onSuccess: () => {
            toast.success("Order voided - inventory restocked.");
            onDone();
            onClose();
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    const fmt = (n: number) => formatAmount(n);
    const cc   = order.currency_code ?? "KES";

    return (
        <Modal open onClose={onClose} title="Void Order" size="sm">
            <div className="p-5 space-y-4">
                <div className="rounded-xl bg-danger-light border border-danger/20 px-4 py-3 text-xs text-danger-dark space-y-1">
                    <p className="font-bold flex items-center gap-1.5">
                        <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>
                        This action cannot be undone
                    </p>
                    <p>Voiding order <strong>{order.order_number}</strong> will permanently cancel it, restock all inventory, and void any pending payments.</p>
                    <p className="font-medium">Order total: {cc} {fmt(order.total_amount)}</p>
                </div>

                <div>
                    <label className="label">Reason for voiding <span className="text-danger">*</span></label>
                    <textarea
                        value={reason}
                        onChange={e => setReason(e.target.value)}
                        className="input resize-none"
                        rows={3}
                        placeholder="e.g. Duplicate order, test order, customer request before payment…"
                        autoFocus
                    />
                    {!reason.trim() && (
                        <p className="mt-1 text-2xs text-warning-dark">A reason is required for audit purposes.</p>
                    )}
                </div>

                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1" disabled={mutation.isPending}>Cancel</button>
                    <button
                        onClick={() => mutation.mutate()}
                        disabled={mutation.isPending || !reason.trim()}
                        className="flex-1 bg-danger text-white rounded-xl px-4 py-2.5 text-sm font-semibold hover:bg-danger/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
                        {mutation.isPending ? "Voiding…" : "Void Order"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

function RefundModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const paidAmount = order.payments
        ?.filter((p: any) => p.status === "paid")
        .reduce((s: number, p: any) => s + countedGross(p), 0) ?? order.total_amount;
    const alreadyRefunded = order.payments
        ?.reduce((s: number, p: any) => s + Number(p.refund_amount ?? 0), 0) ?? 0;
    const maxRefund = paidAmount - alreadyRefunded;

    const [amount, setAmount]           = useState(maxRefund);
    const [reason, setReason]           = useState("");
    const [refundShipping, setRefundShipping] = useState(false);

    const mutation = useMutation({
        mutationFn: () => ordersApi.refund(order.id, { amount, reason, refund_shipping: refundShipping }),
        onSuccess: () => { toast.success("Refund recorded"); onDone(); onClose(); },
        onError:   (e: ApiError) => toast.error(e.message),
    });

    const isPartial = amount < maxRefund && amount > 0;

    return (
        <Modal open title="Record refund" onClose={onClose}>
            <div className="space-y-4 p-5">
                <p className="text-xs text-surface-600">This records the refund in the Hub. It does not send money to the customer.</p>
                {/* Summary */}
                <div className="bg-surface-50 rounded-xl p-3 grid grid-cols-1 gap-3 text-center text-xs sm:grid-cols-3">
                    <div>
                        <p className="text-surface-400">Paid</p>
                        <p className="font-bold text-surface-900 mt-0.5">{fmt(paidAmount, order.currency_code)}</p>
                    </div>
                    <div>
                        <p className="text-surface-400">Already Refunded</p>
                        <p className="font-bold text-warning-dark mt-0.5">{fmt(alreadyRefunded, order.currency_code)}</p>
                    </div>
                    <div>
                        <p className="text-surface-400">Max Refundable</p>
                        <p className="font-bold text-brand-600 mt-0.5">{fmt(maxRefund, order.currency_code)}</p>
                    </div>
                </div>

                {alreadyRefunded > 0 && (
                    <div className="bg-warning-light rounded-xl p-3 text-xs text-warning-dark">
                        ⚠ A refund of {fmt(alreadyRefunded, order.currency_code)} has already been recorded for this order.
                    </div>
                )}

                <div>
                    <label className="label">
                        Refund Amount ({order.currency_code})
                        {isPartial && <span className="ml-2 text-warning-dark font-normal">Partial refund</span>}
                    </label>
                    <input type="number" min={0.01} max={maxRefund} step={0.01} value={amount}
                        onChange={(e) => setAmount(Math.min(maxRefund, parseFloat(e.target.value) || 0))}
                        className="input text-lg font-semibold" autoFocus />
                    <div className="flex gap-2 mt-2">
                        {[25, 50, 75, 100].map((pct) => (
                            <button key={pct} onClick={() => setAmount(Math.round(maxRefund * pct / 100 * 100) / 100)}
                                className={clsx("flex-1 text-2xs py-1 rounded-lg border transition-colors",
                                    amount === Math.round(maxRefund * pct / 100 * 100) / 100
                                        ? "bg-brand-500 text-white border-brand-500"
                                        : "border-surface-200 text-surface-600 hover:border-brand-300")}>
                                {pct}%
                            </button>
                        ))}
                    </div>
                </div>

                <div>
                    <label className="label">Reason <span className="text-danger">*</span></label>
                    <textarea value={reason} onChange={(e) => setReason(e.target.value)}
                        className="input resize-none" rows={2} placeholder="Why is this being refunded?" />
                </div>

                {order.shipping_amount > 0 && (
                    <label className="flex items-center gap-2 cursor-pointer text-xs text-surface-700">
                        <input type="checkbox" checked={refundShipping}
                            onChange={(e) => {
                                setRefundShipping(e.target.checked);
                                setAmount(e.target.checked
                                    ? Math.min(maxRefund, amount + order.shipping_amount)
                                    : Math.max(0, amount - order.shipping_amount));
                            }}
                            className="w-4 h-4 rounded border-surface-300" />
                        Include shipping ({fmt(order.shipping_amount, order.currency_code)}) in refund
                    </label>
                )}

                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button onClick={() => mutation.mutate()}
                        disabled={mutation.isPending || !reason.trim() || amount <= 0 || amount > maxRefund}
                        className="btn-danger flex-1">
                        {mutation.isPending ? "Recording…" : isPartial
                            ? `Record ${fmt(amount, order.currency_code)} refund`
                            : "Record full refund"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

// ── Set Shipping Modal ────────────────────────────────────────────────────────
// Lets staff either pick a preconfigured shipping method (fee auto-set)
// or enter a custom amount manually.

function SetShippingFeeModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const { can } = usePermissions();
    const [selectedMethodId, setSelectedMethodId] = useState<number | null>(null);
    const [amount, setAmount]  = useState(order.shipping_amount ?? 0);
    const [note, setNote]      = useState(order.shipping_fee_note ?? "");
    const [mode, setMode]      = useState<"pick" | "custom">("pick");

    // Orders-side endpoint (orders.set_shipping_fee), active methods only. The
    // Setup endpoint this used to call needed settings.view.
    const { data: methodsData, isLoading: loadingMethods } = useQuery({
        queryKey: ["order-shipping-methods", order.currency_code],
        queryFn:  () => ordersApi.shippingMethods(order.currency_code),
        staleTime: 5 * 60_000,
    });
    const methods: OrderShippingMethod[] = methodsData?.data ?? [];

    const selectedMethod = methods.find((m) => m.id === selectedMethodId) ?? null;
    // A picked method's fee comes priced in the order's currency (fee); the
    // KES figure (flat_rate) is never charged as-is on a foreign order.
    const effectiveAmount = mode === "pick" && selectedMethod
        ? (selectedMethod.cost_type === "free" ? 0 : (selectedMethod.fee ?? 0))
        : amount;

    // Live impact preview. Only the shipping charge — and therefore the balance —
    // moves; the amount already paid and the product prices never change.
    const paid = (order.payments ?? [])
        .filter((p: any) => p.status === "paid")
        .reduce((s: number, p: any) => s + countedNet(p), 0);
    const oldShipping = order.shipping_amount ?? 0;
    const newTotal    = Math.max(0, order.total_amount - oldShipping + effectiveAmount);
    const newBalance  = Math.max(0, newTotal - paid);
    const isPaid      = order.payment_status === "paid";
    const addsBalance = newBalance > 0.01 && effectiveAmount > oldShipping;

    // Anti-fraud: once money has been collected, only an admin may LOWER shipping
    // (raising it is always fine — it just increases what's owed). Mirrors the
    // backend orders.reduce_shipping_fee gate so the UI blocks it up front.
    const isReduction   = effectiveAmount < oldShipping - 0.01;
    const reduceBlocked = isReduction && paid > 0.01 && !can("orders.reduce_shipping_fee");

    const mutation = useMutation({
        mutationFn: () => ordersApi.setShippingFee(order.id, {
            amount:            effectiveAmount,
            note:              note || selectedMethod?.name || undefined,
            shipping_method_id: mode === "pick" && selectedMethodId ? selectedMethodId : undefined,
        }),
        onSuccess: (res) => { toast.success(res?.message ?? "Shipping fee updated"); onDone(); onClose(); },
        onError:   (e: ApiError) => toast.error(e.message),
    });

    const fmt2 = (n: number) => formatAmount(n);

    return (
        <Modal open title="Set Shipping" onClose={onClose}>
            <div className="space-y-4 p-5">
                <p className="text-xs text-surface-500">
                    Select a preconfigured shipping method or enter a custom fee. This updates the order total.
                </p>

                {/* Mode toggle */}
                <div className="flex gap-0 bg-surface-100 rounded-xl p-1">
                    {(["pick", "custom"] as const).map((m) => (
                        <button key={m} onClick={() => setMode(m)}
                            className={clsx("flex-1 py-1.5 text-xs font-semibold rounded-lg transition-all",
                                mode === m ? "bg-white text-surface-900 shadow-sm" : "text-surface-500")}>
                            {m === "pick" ? "Select Method" : "Custom Amount"}
                        </button>
                    ))}
                </div>

                {/* Pick mode - shipping methods list */}
                {mode === "pick" && (
                    <div className="space-y-1.5">
                        {loadingMethods ? (
                            <div className="flex justify-center py-4"><div className="w-5 h-5 border-2 border-brand-400 border-t-transparent rounded-full animate-spin" /></div>
                        ) : methods.length === 0 ? (
                            <div className="text-center py-6 text-xs text-surface-400">
                                <p>No shipping methods configured.</p>
                                <button onClick={() => setMode("custom")} className="mt-1 text-brand-500 hover:underline">
                                    Enter custom amount instead
                                </button>
                            </div>
                        ) : (
                            <>
                                {/* No shipping option */}
                                <button
                                    onClick={() => { setSelectedMethodId(null); setAmount(0); }}
                                    className={clsx(
                                        "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl border text-left transition-all text-xs",
                                        selectedMethodId === null
                                            ? "border-brand-300 bg-brand-50 text-brand-700"
                                            : "border-surface-200 hover:border-surface-300 text-surface-600",
                                    )}>
                                    <span className="flex-1">No shipping / collect in-store</span>
                                    <span className="font-bold text-success">Free</span>
                                    {selectedMethodId === null && (
                                        <svg className="w-3.5 h-3.5 text-brand-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                                        </svg>
                                    )}
                                </button>

                                {methods.map((m) => {
                                    const fee = m.cost_type === "free" ? 0 : (m.fee ?? 0);
                                    const isSelected = selectedMethodId === m.id;
                                    return (
                                        <button key={m.id}
                                            onClick={() => { setSelectedMethodId(m.id); setAmount(fee); }}
                                            className={clsx(
                                                "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl border text-left transition-all text-xs",
                                                isSelected
                                                    ? "border-brand-300 bg-brand-50 text-brand-700"
                                                    : "border-surface-200 hover:border-surface-300 text-surface-600",
                                            )}>
                                            <div className="flex-1 min-w-0">
                                                <p className="font-medium truncate">{m.name}</p>
                                                {m.delivery_time && <p className="text-2xs text-surface-400 mt-0.5">{m.delivery_time}</p>}
                                                {m.zone_name && <p className="text-2xs text-surface-400">{m.zone_name}</p>}
                                            </div>
                                            <span className={clsx("font-bold shrink-0", m.cost_type === "free" ? "text-success" : "text-surface-900")}>
                                                {m.cost_type === "free" ? "Free" : m.fee == null ? "No rate" : `${order.currency_code} ${fmt2(m.fee)}`}
                                            </span>
                                            {isSelected && (
                                                <svg className="w-3.5 h-3.5 text-brand-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                                                </svg>
                                            )}
                                        </button>
                                    );
                                })}
                            </>
                        )}
                    </div>
                )}

                {/* Custom mode - free-text amount */}
                {mode === "custom" && (
                    <div>
                        <label className="label">Shipping Amount ({order.currency_code})</label>
                        <input type="number" min={0} step={0.01} value={amount}
                            onChange={(e) => setAmount(parseFloat(e.target.value) || 0)}
                            className="input text-lg font-semibold" autoFocus />
                    </div>
                )}

                {/* Fee preview */}
                {(effectiveAmount > 0 || (mode === "pick" && selectedMethod)) && (
                    <div className="flex items-center justify-between bg-surface-50 rounded-xl px-3 py-2.5 text-xs">
                        <span className="text-surface-500">Fee to apply</span>
                        <span className="font-bold text-surface-900">
                            {effectiveAmount === 0 ? "Free" : `${order.currency_code} ${fmt2(effectiveAmount)}`}
                        </span>
                    </div>
                )}

                {/* Balance impact — the product price and the amount already paid
                    are never changed; only the shipping charge and the balance move. */}
                {addsBalance && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 space-y-1.5">
                        {isPaid && (
                            <p className="text-2xs font-semibold text-amber-800">
                                This receipt is paid. Adding shipping re-opens it with a balance to collect —
                                the product price and the amount already paid stay exactly the same.
                            </p>
                        )}
                        <div className="flex items-center justify-between text-xs text-surface-600">
                            <span>Already paid</span>
                            <span className="tabular-nums">{order.currency_code} {fmt2(paid)}</span>
                        </div>
                        <div className="flex items-center justify-between text-xs text-surface-600">
                            <span>New order total</span>
                            <span className="tabular-nums">{order.currency_code} {fmt2(newTotal)}</span>
                        </div>
                        <div className="flex items-center justify-between text-xs font-bold text-amber-900 border-t border-amber-200 pt-1.5">
                            <span>Balance now due</span>
                            <span className="tabular-nums">{order.currency_code} {fmt2(newBalance)}</span>
                        </div>
                    </div>
                )}

                {/* Note */}
                <div>
                    <label className="label">Note <span className="text-surface-400">(optional)</span></label>
                    <input type="text" value={note} onChange={(e) => setNote(e.target.value)}
                        className="input" placeholder={selectedMethod?.name ?? "e.g. DHL express, 2-3 days"} />
                </div>

                {/* Admin-only guardrail: lowering shipping after money is collected. */}
                {reduceBlocked && (
                    <div className="rounded-xl border border-danger/30 bg-danger-light/40 px-3 py-2.5">
                        <p className="text-2xs font-semibold text-danger-dark leading-snug">
                            Only an administrator can reduce shipping on a receipt that has already
                            been paid. You can raise the shipping charge, but lowering it must be done
                            by an admin (it would create a refundable balance).
                        </p>
                    </div>
                )}

                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button onClick={() => mutation.mutate()} disabled={mutation.isPending || reduceBlocked}
                        className="btn-primary flex-1">
                        {mutation.isPending ? "Saving…" : "Apply"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

// ── Change Country / Currency Modal ──────────────────────────────────────────
//
// Shown on orders whose payment_status is still "pending" (no payment started).
// Lets staff pick the customer's country; the backend derives the currency and
// sets the is_international flag automatically.

function ChangeCurrencyModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();

    // Load all active currencies and countries in parallel
    const { data: currData } = useQuery({
        queryKey: ["currencies-active"],
        queryFn:  () => get<{ data: Array<{ id: number; code: string; name: string; is_active: boolean }> }>(
            "/v1/admin/currencies-management"
        ),
        staleTime: 300_000,
    });
    const { data: countryData } = useQuery({
        queryKey:  ["countries-all"],
        queryFn:   () => get<{ data: Array<{ code: string; name: string; flag: string | null; default_currency_code: string | null; sale_currency?: string | null; is_active: boolean }> }>(
            "/v1/admin/countries"
        ),
        staleTime: 300_000,
    });

    const activeCurrencies = (currData?.data ?? []).filter((c: any) => c.is_active);
    const countries        = (countryData?.data ?? []).filter((c: any) => c.is_active);

    // Derive the currently-stored country code from the order (may be null on old orders)
    const currentCountry   = (order as any).customer_country_code ?? "";
    const [countryCode, setCountryCode] = useState<string>(currentCountry);
    const [search, setSearch] = useState("");

    // The server's own answer for this country (sale_currency — the one rule:
    // Kenya → KES, a sellable own currency → that, else USD). Never guessed
    // here: the old guess showed BWP for Botswana while the order went to KES.
    const selectedCountryObj = countries.find((c: any) => c.code === countryCode);
    const previewCurrency = selectedCountryObj?.sale_currency
        ?? order.currency_code;

    const homeCountry = "KE"; // matches app_country setting default
    const willBeInternational = countryCode !== "" && countryCode !== homeCountry;

    const filteredCountries = search.trim()
        ? countries.filter((c: any) =>
            c.name.toLowerCase().includes(search.toLowerCase()) ||
            c.code.toLowerCase().includes(search.toLowerCase())
          )
        : countries;

    // The customer asked for another currency (a Botswana customer who wants
    // rand): bill in it, with the reason in the audit trail (owner, 2026-10-29).
    const [onRequest,    setOnRequest]    = useState(false);
    const [requestedCcy, setRequestedCcy] = useState("");
    const [requestWhy,   setRequestWhy]   = useState("");
    const requestReady = !onRequest || (requestedCcy !== "" && (requestedCcy === previewCurrency || requestWhy.trim().length >= 5));
    const billIn = onRequest && requestedCcy ? requestedCcy : previewCurrency;

    const mutation = useMutation({
        mutationFn: () => ordersApi.updateCurrency(order.id, countryCode,
            onRequest && requestedCcy && requestedCcy !== previewCurrency ? { currency_code: requestedCcy, reason: requestWhy.trim() } : undefined),
        onSuccess: (res: any) => {
            if (res.changed) {
                const intlNote = res.is_international ? " - marked as international" : "";
                const totalNote = res.new_total != null
                    ? ` · New total: ${res.currency_code} ${formatAmount(res.new_total as number)}`
                    : "";
                toast.success(`Currency updated to ${res.currency_code}${intlNote}${totalNote}`);
            } else {
                toast.info("No change - country already matches.");
            }
            onDone();
            onClose();
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    // Same country, wrong currency (a Botswana order left in KES) is a change too.
    const canSave = countryCode.trim().length === 2 && requestReady
        && (countryCode !== currentCountry || billIn !== order.currency_code);

    return (
        <Modal open title="Change Country / Currency" onClose={onClose}>
            <div className="space-y-4 p-5">
                <p className="text-xs text-surface-500">
                    Select the country the customer is paying from. Kenya pays in KES; a country
                    whose own currency the shop sells in (Zambia, for one) pays in that; everyone
                    else pays in USD. The order is flagged international outside Kenya.
                </p>
                <div className="flex items-start gap-2 bg-info-50 border border-info-200 rounded-xl px-3 py-2.5 text-2xs text-info-800">
                    <svg className="w-3.5 h-3.5 text-info-600 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z"/>
                    </svg>
                    <span>All item prices will be <strong>repriced</strong> to the new currency - either from a direct price entry or by converting from the base currency rate. The order total will be recalculated and logged in the audit trail.</span>
                </div>

                {/* Current values */}
                <div className="flex items-center gap-3 bg-surface-50 rounded-xl px-3 py-2.5 text-xs">
                    <div className="flex-1">
                        <p className="text-surface-400">Current</p>
                        <p className="font-semibold text-surface-900">
                            {currentCountry
                                ? `${countries.find((c: any) => c.code === currentCountry)?.name ?? currentCountry} · ${order.currency_code}`
                                : `${order.currency_code} (country not set)`}
                        </p>
                    </div>
                    {canSave && (
                        <>
                            <svg className="w-4 h-4 text-surface-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M17 8l4 4m0 0l-4 4m4-4H3"/>
                            </svg>
                            <div className="flex-1 text-right">
                                <p className="text-surface-400">New</p>
                                <p className="font-semibold text-surface-900">
                                    {selectedCountryObj?.name ?? countryCode} · {previewCurrency}
                                    {willBeInternational && (
                                        <span className="ml-1.5 text-info-600">🌐</span>
                                    )}
                                </p>
                            </div>
                        </>
                    )}
                </div>

                {/* International warning */}
                {canSave && willBeInternational && (
                    <div className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                        <svg className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>
                        </svg>
                        <p className="text-2xs text-amber-800 leading-snug">
                            <span className="font-bold">International order.</span>{" "}
                            Any payment made via a non-integrated method (bank transfer, cheque, etc.)
                            will require admin approval before the order can proceed.
                        </p>
                    </div>
                )}

                {/* Country search */}
                <div>
                    <label className="label">Country</label>
                    <input
                        type="search"
                        placeholder="Search country…"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        className="input mb-2"
                        autoFocus
                    />
                    <div className="max-h-52 overflow-y-auto border border-surface-200 rounded-xl divide-y divide-line">
                        {filteredCountries.length === 0 ? (
                            <p className="text-xs text-surface-400 italic px-3 py-4 text-center">No countries found.</p>
                        ) : filteredCountries.map((c: any) => (
                            <button
                                key={c.code}
                                onClick={() => setCountryCode(c.code)}
                                className={clsx(
                                    "w-full flex items-center gap-2.5 px-3 py-2 text-left text-xs transition-colors",
                                    countryCode === c.code
                                        ? "bg-brand-50 text-brand-700 font-semibold"
                                        : "text-surface-700 hover:bg-surface-50"
                                )}
                            >
                                {c.flag && <span className="text-base shrink-0">{c.flag}</span>}
                                <span className="flex-1 truncate">{c.name}</span>
                                <span className="text-2xs font-mono text-surface-400 shrink-0">{c.code}</span>
                                {c.default_currency_code && (
                                    <span className="text-2xs font-semibold text-surface-500 shrink-0">{c.default_currency_code}</span>
                                )}
                                {countryCode === c.code && (
                                    <svg className="w-3.5 h-3.5 text-brand-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5"/>
                                    </svg>
                                )}
                            </button>
                        ))}
                    </div>
                </div>

                {/* Active currencies note */}
                {activeCurrencies.length > 0 && (
                    <p className="text-2xs text-surface-400">
                        Active currencies: {activeCurrencies.map((c: any) => c.code).join(", ")}
                    </p>
                )}

                <div className="rounded-xl border border-line px-3 py-2.5 space-y-2">
                    <label className="flex items-center gap-2 text-xs font-medium text-surface-700">
                        <input type="checkbox" checked={onRequest} onChange={e => setOnRequest(e.target.checked)} />
                        The customer asked to pay in another currency
                    </label>
                    {onRequest && (
                        <>
                            <select className="input w-full text-sm" value={requestedCcy} onChange={e => setRequestedCcy(e.target.value)}>
                                <option value="">Choose the currency…</option>
                                {activeCurrencies.map((c: any) => <option key={c.code} value={c.code}>{c.code} · {c.name}</option>)}
                            </select>
                            {requestedCcy && requestedCcy !== previewCurrency && (
                                <textarea rows={2} className="input w-full text-sm" maxLength={300} value={requestWhy} onChange={e => setRequestWhy(e.target.value)}
                                    placeholder={`Why? For example: "asked for the price in ${requestedCcy}".`} />
                            )}
                            <p className="text-2xs text-surface-500">Prices are re-worked in that currency from the price list. The reason goes in the order's audit trail.</p>
                        </>
                    )}
                </div>

                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button
                        onClick={() => mutation.mutate()}
                        disabled={mutation.isPending || !canSave}
                        className="btn-primary flex-1 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        {mutation.isPending ? "Saving…" : `Apply - ${billIn}`}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

// ── Set Deposit Modal ─────────────────────────────────────────────────────────

function SetDepositModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const qc = useQueryClient();
    const [depositAmount, setDepositAmount] = useState(
        order.deposit_amount ?? Math.round(order.total_amount * 0.5 * 100) / 100
    );
    const [balanceDueDate, setBalanceDueDate] = useState(order.balance_due_date ?? "");

    const mutation = useMutation({
        mutationFn: () => ordersApi.setDeposit(order.id, {
            deposit_amount: depositAmount,
            balance_due_date: balanceDueDate || undefined,
        }),
        onSuccess: (res) => {
            // Phase 3C: credit past the maker's band waits for finance; the terms stay until signed.
            if (res.proposal && res.proposal.status !== "applied") toast.info(res.message);
            else toast.success("Deposit terms saved");
            qc.invalidateQueries({ queryKey: [PROPOSALS_QUERY_KEY] });
            onDone(); onClose();
        },
        onError:   (e: ApiError) => toast.error(e.message),
    });

    const cc = order.currency_code;
    const presets = [25, 30, 50].map(pct => ({
        pct,
        val: Math.round(order.total_amount * pct / 100 * 100) / 100,
    }));

    return (
        <Modal open title="Set Deposit Terms" onClose={onClose}>
            <div className="space-y-4 p-5">
                <p className="text-xs text-surface-500">
                    The customer will pay this deposit now and settle the balance later.
                </p>
                <NeedsApprovalHint>
                    The balance left on credit is what is approved: up to KES 20,000 (with the same
                    customer&apos;s other credit today) applies at once; more needs finance, and above
                    KES 200,000 the super admin too.
                </NeedsApprovalHint>
                <PendingChanges subjectType="order" subjectIds={[order.id]} />
                <div>
                    <label className="label">Minimum Deposit ({cc})</label>
                    <input type="number" min={0.01} step={0.01}
                        max={order.total_amount - 0.01}
                        value={depositAmount}
                        onChange={(e) => setDepositAmount(parseFloat(e.target.value) || 0)}
                        className="input text-lg font-semibold" autoFocus />
                    <div className="flex gap-2 mt-2">
                        {presets.map(({ pct, val }) => (
                            <button key={pct} onClick={() => setDepositAmount(val)}
                                className={clsx("flex-1 text-2xs py-1.5 rounded-lg border transition-colors",
                                    depositAmount === val
                                        ? "bg-brand-500 text-white border-brand-500"
                                        : "border-surface-200 text-surface-600 hover:border-brand-300")}>
                                {pct}% ({fmt(val, cc)})
                            </button>
                        ))}
                    </div>
                </div>
                <div>
                    <label className="label">Balance Due Date <span className="text-surface-400">(optional)</span></label>
                    <input type="date" value={balanceDueDate}
                        onChange={(e) => setBalanceDueDate(e.target.value)}
                        className="input" />
                </div>
                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button onClick={() => mutation.mutate()}
                        disabled={mutation.isPending || depositAmount <= 0 || depositAmount >= order.total_amount}
                        className="btn-primary flex-1">
                        {mutation.isPending ? "Saving…" : "Save Deposit Terms"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

// ── Add Payment Modal ─────────────────────────────────────────────────────────

function AddPaymentModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const totalPaid = order.payments
        ?.filter((p: any) => p.status === "paid")
        .reduce((s: number, p: any) => s + countedNet(p), 0) ?? 0;
    const outstanding = Math.max(0, order.total_amount - totalPaid);

    const [method, setMethod]                     = useState("");
    const [customMethodName, setCustomMethodName] = useState("");
    const [amount, setAmount]                     = useState(outstanding);
    const [reference, setReference]               = useState("");
    const [phone, setPhone]                       = useState(order.customer_phone ?? "");
    const taxInclusive = order.prices_include_tax ?? true; // derived from order - not user-editable
    const [payNotes, setPayNotes]                 = useState("");
    const [proofFile, setProofFile]               = useState<File | null>(null);
    const [proofOriginalSize, setProofOriginalSize] = useState<number>(0);
    const [proofCompressing,  setProofCompressing]  = useState(false);
    const proofInputRef = useRef<HTMLInputElement>(null);

    const handleProofFileSelect = async (f: File) => {
        setProofOriginalSize(f.size);
        if (f.type.startsWith("image/")) {
            setProofCompressing(true);
            try {
                const { compressImage } = await import("@/utils/compressImage");
                const compressed = await compressImage(f);
                setProofFile(compressed);
            } catch {
                setProofFile(f);
            } finally {
                setProofCompressing(false);
            }
        } else {
            setProofFile(f);
        }
    };

    // ── M-Pesa STK state ──────────────────────────────────────────────────────
    type StkStep = "idle" | "waiting" | "confirmed" | "failed";
    const [stkStep, setStkStep]     = useState<StkStep>("idle");
    const [stkError, setStkError]   = useState("");
    const [pushing, setPushing]     = useState(false);
    const [manualRef, setManualRef] = useState("");
    const [verifying, setVerifying] = useState(false);
    const [verifyMsg, setVerifyMsg] = useState<{ ok: boolean; text: string } | null>(null);
    // A code Safaricom has not confirmed is recorded only when the user
    // chooses to; the payment then follows the M-Pesa method's approval rule.
    const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
    const pollRef   = useRef<ReturnType<typeof setInterval>>();
    const pollCount = useRef(0);
    const MAX_POLLS = 18;
    const stopPolling = () => { if (pollRef.current) clearInterval(pollRef.current); };
    useEffect(() => () => stopPolling(), []);

    // ── Paystack state ────────────────────────────────────────────────────────
    const [paystackEmail, setPaystackEmail]   = useState(order.customer_email ?? "");
    const [paystackUrl, setPaystackUrl]       = useState<string | null>(null);
    const [paystackRef, setPaystackRef]       = useState("");
    const [paystackInit, setPaystackInit]     = useState(false);
    const [paystackError, setPaystackError]   = useState("");

    // Active payment methods for this order's currency — the checkout-facing
    // list POS uses. Not paymentMethodsApi.list(): that is Setup
    // (settings.view), which the people recording payments do not hold.
    const { data: methodsData, isLoading: methodsLoading } = useQuery({
        queryKey: ["payment-methods-available", order.currency_code],
        queryFn:  () => paymentMethodsApi.availableForSale(order.currency_code),
        staleTime: 60_000,
    });

    const configuredMethods: PaymentMethodSetup[] = (methodsData?.data ?? []).filter(
        (m: PaymentMethodSetup) => {
            if (!m.is_active) return false;
            // Only offer methods that support the order's currency.
            // An empty supported_currencies array means "all currencies".
            const supported = (m as any).supported_currencies as string[] | null | undefined;
            return !supported || supported.length === 0 || supported.includes(order.currency_code);
        }
    );

    const OTHER_CODE = "__other__";
    const allMethods = [
        ...configuredMethods,
        { code: OTHER_CODE, name: "Other", type: "other", is_active: true, is_default: false, requires_approval: true } as any,
    ];

    useEffect(() => {
        if (method === "" && configuredMethods.length > 0) {
            setMethod(configuredMethods[0].code);
        }
    }, [configuredMethods, method]);

    const cc              = order.currency_code;
    const effectiveMethod = method === OTHER_CODE ? "other" : method;
    // Approval policy comes from the backend's effective `requires_approval` flag
    // on the selected method — the single source of truth shared with the server,
    // so I&M (settles instantly) and manual rails (cheque/bank/WU/MoneyGram) are
    // classified identically here and server-side. Fall back to the legacy list
    // only if the flag is missing (older API).
    const selectedMethodObj = allMethods.find((m: any) => m.code === method);
    const methodRequiresApproval = selectedMethodObj?.requires_approval
        ?? !["cash", "mpesa", "card", "card_paystack", "card_flutterwave", "paystack"].includes(effectiveMethod);
    const isAutomated     = !methodRequiresApproval;
    const isManualMethod  = methodRequiresApproval;
    const isOtherMethod   = method === OTHER_CODE;
    const isBankMethod    = effectiveMethod === "bank_transfer";
    const isMpesaMethod   = effectiveMethod === "mpesa";
    const isPaystackMethod = method === "paystack" || effectiveMethod === "card_paystack";
    const needsApproval   = methodRequiresApproval;
    const showProofUpload = isManualMethod;
    const referenceRequired = isBankMethod || isOtherMethod;
    const canSubmit = amount > 0
        && (!referenceRequired || reference.trim().length > 0)
        && (!isOtherMethod || customMethodName.trim().length > 0)
        // For Paystack after page opened, require a reference
        && (!isPaystackMethod || !paystackUrl || paystackRef.trim().length > 0);

    // Tax on this payment is proportional to the order's tax share of the total.
    // We use the stored tax_amount/total_amount ratio so it works with mixed per-product rates.
    const orderTaxRatio  = order.total_amount > 0 ? (order.tax_amount ?? 0) / order.total_amount : 0;
    const taxOnAmount    = !taxInclusive && orderTaxRatio > 0 ? Math.round(amount * orderTaxRatio * 100) / 100 : 0;
    const fmt = (n: number) => formatAmount(n);

    // ── M-Pesa STK Push ───────────────────────────────────────────────────────
    const initiateStkPush = async () => {
        setPushing(true); setStkError("");
        try {
            await post(`/v1/admin/orders/${order.id}/payment`, {
                payment_method: "mpesa",
                phone: phone.trim(),
            });
            setStkStep("waiting");
            startPolling();
        } catch (e: any) {
            setStkError(e.message ?? "Failed to send STK push. Check the phone number and try again.");
            setStkStep("idle");
        } finally {
            setPushing(false);
        }
    };

    // Watches the order until the Hub records the money (an STK push answered,
    // or Safaricom's reply to a receipt check).
    const startPolling = () => {
        stopPolling();
        pollCount.current = 0;
        pollRef.current = setInterval(async () => {
            pollCount.current += 1;
            if (pollCount.current >= MAX_POLLS) {
                stopPolling(); setStkStep("failed");
                setStkError("No confirmation received within 3 minutes. Use the transaction code below to complete manually.");
                return;
            }
            try {
                const res = await get<any>(`/v1/admin/orders/${order.id}`);
                const status = res?.order?.payment_status ?? res?.payment_status;
                if (status === "paid" || status === "partial") {
                    stopPolling(); setStkStep("confirmed");
                    toast.success("M-Pesa payment confirmed!");
                    setTimeout(() => { onDone(); onClose(); }, 1200);
                }
            } catch { /* ignore */ }
        }, 10_000);
    };

    // ── M-Pesa manual Daraja verify ───────────────────────────────────────────
    const verifyManual = async () => {
        const code = manualRef.trim();
        if (!code) return;
        setVerifying(true); setVerifyMsg(null); setUnconfirmed(null);
        try {
            const orderRes = await get<any>(`/v1/admin/orders/${order.id}`);
            const pendingPayment = orderRes?.order?.payments?.find(
                (p: any) => p.status === "pending" && p.payment_method === "mpesa"
            );
            if (!pendingPayment) {
                setVerifyMsg({ ok: false, text: "There is no M-Pesa request on this order to check the code against." });
                setUnconfirmed(code);
                return;
            }
            const res = await ordersApi.verifyMpesa(order.id, pendingPayment.id, code);
            if (res.pending) {
                // Safaricom took the question; the answer settles the payment.
                setVerifyMsg({ ok: true, text: res.message });
                startPolling();
                return;
            }
            stopPolling(); setStkStep("confirmed");
            setVerifyMsg({ ok: true, text: "Safaricom confirmed the payment." });
            toast.success("M-Pesa payment confirmed!");
            setTimeout(() => { onDone(); onClose(); }, 1200);
        } catch (e: any) {
            setVerifyMsg({ ok: false, text: e?.message ?? "Safaricom did not confirm this code." });
            setUnconfirmed(code);
        } finally {
            setVerifying(false);
        }
    };

    const recordMpesaManual = (code: string) => {
        setUnconfirmed(null);
        setReference(code);
        manualMutation.mutate({ ref: code });
    };

    // ── Record payment mutation (manual/cash/bank/other) ─────────────────────
    const manualMutation = useMutation({
        mutationFn: async ({ ref }: { ref?: string } = {}) => {
            const res = await ordersApi.addPayment(order.id, {
                method:             effectiveMethod,
                amount,
                reference:          (ref ?? reference) || undefined,
                phone:              phone || undefined,
                tax_inclusive:      taxInclusive,
                notes:              payNotes || undefined,
                custom_method_name: isOtherMethod ? customMethodName : undefined,
            });
            if (proofFile && res.payment?.id) {
                const { compressImage } = await import("@/utils/compressImage");
                const fileToUpload = await compressImage(proofFile).catch(() => proofFile);
                const form = new FormData();
                form.append("proof", fileToUpload);
                await import("@/api/client").then(({ api }) =>
                    api.post(`/v1/admin/payments/${res.payment.id}/upload-proof`, form, {
                        headers: { "Content-Type": "multipart/form-data" },
                    })
                );
            }
            return res;
        },
        onSuccess: (res: any) => {
            // Trust the server's classification, not the local guess, so the
            // message can never contradict how the payment was actually recorded.
            const serverNeedsApproval = res?.requires_approval ?? needsApproval;
            toast.success(serverNeedsApproval
                ? "Payment submitted - awaiting admin approval before it takes effect"
                : "Payment recorded"
            );
            onDone(); onClose();
        },
        onError: (e: ApiError) => {
            // 'overpayment' means the webhook already paid it — treat as success
            if ((e as any)?.reason === "overpayment" || e.message?.includes("already been fully paid")) {
                toast.success("Payment already confirmed by Paystack ✓");
                onDone(); onClose();
            } else {
                toast.error(e.message);
            }
        },
    });

    // ── Paystack initiation ───────────────────────────────────────────────────
    const initiatePaystack = async () => {
        if (!paystackEmail.trim()) return;
        setPaystackInit(true); setPaystackError("");
        try {
            const res = await post<{ authorization_url: string }>(`/v1/admin/orders/${order.id}/payment`, {
                payment_method: effectiveMethod,
                email: paystackEmail.trim(),
            });
            if ((res as any).authorization_url) {
                setPaystackUrl((res as any).authorization_url);
                window.open((res as any).authorization_url, "_blank", "noopener");
                startPaystackPoll();
            }
        } catch (e: any) {
            setPaystackError(e.message ?? "Could not initiate Paystack payment");
        } finally {
            setPaystackInit(false);
        }
    };

    const paystackPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const startPaystackPoll = () => {
        if (paystackPollRef.current) clearInterval(paystackPollRef.current);
        let polls = 0;
        paystackPollRef.current = setInterval(async () => {
            polls++;
            try {
                const latest = await get<any>(`/v1/admin/orders/${order.id}`);
                const status = latest?.order?.payment_status ?? latest?.payment_status;
                if (status === "paid") {
                    clearInterval(paystackPollRef.current!);
                    paystackPollRef.current = null;
                    toast.success("Paystack payment confirmed ✓");
                    onDone(); onClose();
                }
            } catch { /* ignore */ }
            if (polls >= 24) {
                clearInterval(paystackPollRef.current!);
                paystackPollRef.current = null;
            }
        }, 5000);
    };

    // ── Reset per-method state on switch ─────────────────────────────────────
    const switchMethod = (code: string) => {
        setMethod(code);
        setReference(""); setManualRef(""); setCustomMethodName("");
        setStkStep("idle"); setStkError(""); setVerifyMsg(null);
        setPaystackUrl(null); setPaystackRef(""); setPaystackError("");
        stopPolling();
        if (paystackPollRef.current) { clearInterval(paystackPollRef.current); paystackPollRef.current = null; }
    };

    const handleSubmit = async () => {
        if (isPaystackMethod && paystackUrl) {
            // Before recording, check if webhook already paid this order
            try {
                const latest = await get<any>(`/v1/admin/orders/${order.id}`);
                const currentStatus = latest?.order?.payment_status ?? latest?.payment_status;
                if (currentStatus === "paid") {
                    toast.success("Payment already confirmed via Paystack ✓");
                    onDone(); onClose();
                    return;
                }
            } catch { /* ignore — proceed to manual record */ }
            manualMutation.mutate({ ref: paystackRef });
        } else {
            manualMutation.mutate({});
        }
    };

    return (
        <Modal open title="Record Payment" onClose={onClose}>
            <div className="space-y-4 p-5">

                {/* Balance summary */}
                <div className="bg-surface-50 rounded-xl p-3 flex items-center justify-between text-xs">
                    <span className="text-surface-500">Outstanding balance</span>
                    <span className={clsx("font-bold text-base", outstanding > 0 ? "text-danger" : "text-success")}>
                        {cc} {fmt(outstanding)}
                    </span>
                </div>

                {/* Deposit reminder */}
                {order.deposit_amount && order.payment_status === "pending" && (
                    <div className="bg-info-light rounded-xl px-3 py-2 text-xs text-info flex items-start gap-1.5">
                        <svg className="w-3.5 h-3.5 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
                        <span>Minimum deposit: <strong>{cc} {fmt(order.deposit_amount)}</strong>
                        {order.balance_due_date && (
                            <> · Balance due {new Date(order.balance_due_date).toLocaleDateString("en-KE", { dateStyle: "medium" })}</>
                        )}
                        </span>
                    </div>
                )}

                {/* Method grid - configured methods + Other */}
                <div>
                    <label className="label">Payment Method</label>
                    {methodsLoading ? (
                        <div className="flex items-center gap-2 py-3 text-xs text-surface-400">
                            <Spinner size="xs" /> Loading configured methods…
                        </div>
                    ) : configuredMethods.length === 0 ? (
                        <p className="text-xs text-warning-dark bg-warning-light rounded-xl px-3 py-2">
                            No active payment methods configured.{" "}
                            <Link to="/settings/payment-methods" className="font-semibold underline">Set them up →</Link>
                        </p>
                    ) : (
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                            {allMethods.map((pm: any) => {
                                const isOther = pm.code === OTHER_CODE;
                                const icon    = isOther                    ? "💰"
                                    : pm.type === "mobile_money"           ? "📱"
                                    : pm.type === "card"                   ? "💳"
                                    : pm.type === "cash"                   ? "💵"
                                    : pm.type === "bank_transfer"          ? "🏦" : "💰";
                                const isSelected = method === pm.code;
                                const pmIsManual = pm.requires_approval
                                    ?? !["cash","mpesa","card","card_paystack","card_flutterwave","paystack"]
                                        .includes(pm.code === OTHER_CODE ? "other" : pm.code);
                                return (
                                    <button key={pm.code} onClick={() => switchMethod(pm.code)}
                                        className={clsx(
                                            "flex flex-col items-center gap-1 py-3 rounded-xl border text-xs font-medium transition-all",
                                            isSelected
                                                ? "border-brand-500 bg-brand-50 text-brand-700"
                                                : "border-surface-200 text-surface-500 hover:border-brand-300"
                                        )}>
                                        <span className="text-lg">{icon}</span>
                                        <span className="truncate max-w-full px-1 text-center">{pm.name}</span>
                                        {isSelected && pmIsManual && (
                                            <span className="text-2xs text-amber-600 font-semibold">Needs approval</span>
                                        )}
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>

                {/* Approval notice - ALL manual methods */}
                {needsApproval && method !== "" && (
                    <div className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
                        <svg className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>
                        </svg>
                        <p className="text-2xs text-amber-800 leading-snug">
                            <span className="font-bold">Requires admin approval.</span>{" "}
                            This payment will stay pending until an administrator reviews and approves it.
                            The order cannot be completed until all payments are approved.
                        </p>
                    </div>
                )}

                {/* Amount */}
                <div>
                    <label className="label">Amount ({cc})</label>
                    <input type="number" min={0.01} step={0.01} value={amount}
                        onChange={(e) => setAmount(parseFloat(e.target.value) || 0)}
                        className="input text-lg font-semibold" autoFocus />
                    {outstanding > 0 && amount < outstanding && amount > 0 && (
                        <p className="text-2xs text-warning-dark mt-1">
                            Partial payment - {cc} {fmt(outstanding - amount)} will remain outstanding
                        </p>
                    )}
                </div>

                {/* Tax note - read-only, derived from order settings */}
                {order.tax_amount > 0 && (
                    <div className="rounded-xl bg-surface-50 border border-line px-3 py-2.5 text-2xs text-surface-500">
                        {taxInclusive
                            ? <>Tax ({cc} {fmt(order.tax_amount)}) is <strong>included</strong> in the prices above.</>
                            : <>Tax ({cc} {fmt(taxOnAmount > 0 ? taxOnAmount : order.tax_amount)}) is <strong>added on top</strong> of the net price.</>
                        }
                    </div>
                )}

                {/* ── M-PESA: STK Push + Transaction Code (same UI as POS) ─── */}
                {isMpesaMethod && (
                    <div className="space-y-0">

                        {/* Section 1: STK Push */}
                        <div className="rounded-xl border border-success-200 bg-success-50/60 overflow-hidden">
                            <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-success-200/70 bg-success-100/50">
                                <div className="w-6 h-6 rounded-lg bg-success-600 flex items-center justify-center shrink-0">
                                    <svg className="w-3.5 h-3.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 8.25h3m-3 4.5h3"/>
                                    </svg>
                                </div>
                                <div className="flex-1 min-w-0">
                                    <p className="text-xs font-bold text-success-900">STK Push</p>
                                    <p className="text-2xs text-success-700">Send a payment prompt directly to the customer's phone</p>
                                </div>
                                {stkStep === "waiting" && (
                                    <span className="flex items-center gap-1 text-2xs text-success-700 font-semibold shrink-0">
                                        <span className="w-1.5 h-1.5 rounded-full bg-success-500 animate-pulse" />Waiting…
                                    </span>
                                )}
                                {stkStep === "confirmed" && (
                                    <span className="flex items-center gap-1 text-2xs text-success font-semibold shrink-0">
                                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5"/></svg>
                                        Confirmed
                                    </span>
                                )}
                            </div>

                            <div className="px-4 py-3 space-y-3">
                                {stkStep === "confirmed" && (
                                    <div className="flex items-center gap-3 py-2">
                                        <div className="w-9 h-9 rounded-full bg-success flex items-center justify-center shrink-0">
                                            <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5"/></svg>
                                        </div>
                                        <div>
                                            <p className="text-sm font-bold text-success-dark">M-Pesa Payment Confirmed!</p>
                                            <p className="text-2xs text-success-dark/70">Refreshing order…</p>
                                        </div>
                                    </div>
                                )}
                                {stkStep === "waiting" && (
                                    <div className="space-y-2.5">
                                        <div className="flex items-center gap-3 bg-success-100 rounded-xl px-3 py-2.5">
                                            <div className="w-7 h-7 border-[2.5px] border-success-500 border-t-transparent rounded-full animate-spin shrink-0" />
                                            <div className="flex-1 min-w-0">
                                                <p className="text-xs font-semibold text-success-800">Prompt sent to {phone}</p>
                                                <p className="text-2xs text-success-600">Ask the customer to enter their M-Pesa PIN now.</p>
                                            </div>
                                        </div>
                                        <button onClick={() => { stopPolling(); setStkStep("idle"); setStkError(""); }}
                                            className="w-full text-xs text-surface-400 hover:text-danger transition-colors py-1 underline underline-offset-2">
                                            Cancel STK push
                                        </button>
                                    </div>
                                )}
                                {(stkStep === "idle" || stkStep === "failed") && (
                                    <>
                                        {stkError && (
                                            <div className="bg-danger-light rounded-lg px-3 py-2 text-2xs text-danger leading-snug">{stkError}</div>
                                        )}
                                        <div className="flex gap-2">
                                            <input type="tel" value={phone} onChange={e => setPhone(e.target.value)}
                                                placeholder="+254 700 000 000"
                                                className="input text-sm font-mono flex-1 min-w-0" />
                                            <button onClick={initiateStkPush} disabled={pushing || !phone.trim()}
                                                className="shrink-0 px-4 py-2 rounded-xl text-xs font-bold text-white bg-success-700 hover:bg-success-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 whitespace-nowrap">
                                                {pushing
                                                    ? <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                                                    : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5"/></svg>
                                                }
                                                {pushing ? "Sending…" : "Send Push"}
                                            </button>
                                        </div>
                                        <p className="text-2xs text-success-700/70">Customer will receive a prompt on their phone to enter their PIN.</p>
                                    </>
                                )}
                            </div>
                        </div>

                        {/* Divider */}
                        <div className="relative flex items-center py-3">
                            <div className="flex-1 border-t border-surface-150" />
                            <span className="mx-3 text-2xs font-semibold text-surface-400 uppercase tracking-widest bg-white px-1">or confirm with transaction code</span>
                            <div className="flex-1 border-t border-surface-150" />
                        </div>

                        {/* Section 2: Manual transaction code + Daraja verify */}
                        <div className="rounded-xl border border-surface-200 bg-white overflow-hidden">
                            <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-line bg-surface-50">
                                <div className="w-6 h-6 rounded-lg bg-surface-700 flex items-center justify-center shrink-0">
                                    <svg className="w-3.5 h-3.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z"/>
                                    </svg>
                                </div>
                                <div className="flex-1 min-w-0">
                                    <p className="text-xs font-bold text-surface-900">Transaction Code</p>
                                    <p className="text-2xs text-surface-500">Enter code from customer's SMS - verified with Daraja before confirming</p>
                                </div>
                            </div>
                            <div className="px-4 py-3 space-y-3">
                                {verifyMsg && (
                                    <div className={clsx("rounded-lg px-3 py-2 text-2xs leading-snug font-medium",
                                        verifyMsg.ok ? "bg-success-light text-success-dark" : "bg-warning-light text-warning-dark")}>
                                        {verifyMsg.text}
                                    </div>
                                )}
                                <div className="flex gap-2">
                                    <input type="text" value={manualRef}
                                        onChange={e => setManualRef(e.target.value.toUpperCase())}
                                        placeholder="e.g. QHK7XXXXXYZ"
                                        className="input font-mono tracking-widest text-sm flex-1 min-w-0"
                                        disabled={stkStep === "confirmed"} />
                                    <button onClick={verifyManual}
                                        disabled={verifying || !manualRef.trim() || stkStep === "confirmed"}
                                        className="shrink-0 px-4 py-2 rounded-xl text-xs font-bold text-white bg-surface-800 hover:bg-surface-900 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 whitespace-nowrap">
                                        {verifying
                                            ? <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                                            : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5"/></svg>
                                        }
                                        {verifying ? "Checking…" : "Verify & Confirm"}
                                    </button>
                                </div>
                                {unconfirmed && stkStep !== "confirmed" ? (
                                    <button onClick={() => recordMpesaManual(unconfirmed)}
                                        disabled={manualMutation.isPending}
                                        className="w-full px-4 py-2 rounded-xl text-xs font-bold text-warning-dark bg-warning-light hover:opacity-90 disabled:opacity-40 transition-opacity">
                                        Record {unconfirmed} without Safaricom confirmation
                                    </button>
                                ) : (
                                    <p className="text-2xs text-surface-400">The code is checked with Safaricom before the payment is recorded.</p>
                                )}
                            </div>
                        </div>
                    </div>
                )}

                {/* ── PAYSTACK: Email → open page → confirm with reference ─── */}
                {isPaystackMethod && (
                    <div className="space-y-3">
                        {!paystackUrl ? (
                            <>
                                <div className="bg-info-50 border border-info-200 rounded-xl px-3 py-2.5 text-xs text-info-700">
                                    <p className="font-semibold">Paystack card payment</p>
                                    <p className="mt-0.5 opacity-80">Enter the customer's email to open a secure Paystack payment page. The customer completes payment there - no card details pass through this system.</p>
                                </div>
                                <div>
                                    <label className="label">Customer Email <span className="text-danger">*</span></label>
                                    <input type="email" value={paystackEmail}
                                        onChange={e => setPaystackEmail(e.target.value)}
                                        placeholder="customer@example.com" className="input" autoFocus />
                                </div>
                                {paystackError && (
                                    <div className="bg-danger-light rounded-xl px-3 py-2 text-xs text-danger">{paystackError}</div>
                                )}
                                <button onClick={initiatePaystack} disabled={paystackInit || !paystackEmail.trim()}
                                    className="btn-primary w-full gap-2 disabled:opacity-50">
                                    {paystackInit
                                        ? <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Opening Paystack…</>
                                        : <><svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>Open Paystack Payment Page →</>}
                                </button>
                            </>
                        ) : (
                            <>
                                <div className="bg-info-light border border-info/30 rounded-xl px-4 py-3 text-xs text-info">
                                    <p className="font-semibold">Paystack payment page opened</p>
                                    <p className="mt-0.5 opacity-80">Ask the customer to complete payment on the Paystack page. Once done, enter the Paystack reference code below to confirm.</p>
                                </div>
                                <button onClick={() => window.open(paystackUrl, "_blank", "noopener")}
                                    className="btn-secondary w-full text-xs gap-2">
                                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>
                                    Re-open Paystack page
                                </button>
                                <div>
                                    <label className="label">Paystack Reference <span className="text-danger">*</span></label>
                                    <input type="text" value={paystackRef} onChange={e => setPaystackRef(e.target.value)}
                                        className="input font-mono" placeholder="e.g. T123456789" autoFocus />
                                    <p className="mt-1 text-2xs text-surface-400">Copy the transaction reference from the Paystack confirmation page or SMS.</p>
                                </div>
                            </>
                        )}
                    </div>
                )}

                {/* Card reference (optional, non-Paystack card) */}
                {effectiveMethod === "card" && !isPaystackMethod && (
                    <div>
                        <label className="label">Approval Code <span className="text-surface-400">(optional)</span></label>
                        <input type="text" value={reference} onChange={(e) => setReference(e.target.value)}
                            className="input" placeholder="Terminal approval code" />
                    </div>
                )}

                {/* Cash - no extra fields needed */}

                {/* Bank transfer - required reference */}
                {isBankMethod && (
                    <div>
                        <label className="label">Transfer Reference <span className="text-danger">*</span></label>
                        <input type="text" value={reference} onChange={(e) => setReference(e.target.value)}
                            className={clsx("input", !reference.trim() && "border-warning")}
                            placeholder="Bank transfer / RTGS reference number" />
                        {!reference.trim() && (
                            <p className="text-2xs text-warning-dark mt-1">Required - needed for the approval request.</p>
                        )}
                    </div>
                )}

                {/* Other method - custom name (required) + reference (required) */}
                {isOtherMethod && (
                    <>
                        <div>
                            <label className="label">Payment Method Name <span className="text-danger">*</span></label>
                            <input type="text" value={customMethodName} onChange={(e) => setCustomMethodName(e.target.value)}
                                className={clsx("input", !customMethodName.trim() && "border-warning")}
                                placeholder="e.g. Cheque, Wire Transfer, PayPal, RTGS…" />
                            {!customMethodName.trim() && (
                                <p className="text-2xs text-warning-dark mt-1">Specify exactly how the customer is paying.</p>
                            )}
                        </div>
                        <div>
                            <label className="label">Payment Reference <span className="text-danger">*</span></label>
                            <input type="text" value={reference} onChange={(e) => setReference(e.target.value)}
                                className={clsx("input", !reference.trim() && "border-warning")}
                                placeholder="Transaction ID, cheque number, or confirmation code…" />
                            {!reference.trim() && (
                                <p className="text-2xs text-warning-dark mt-1">Required - needed for the approval request.</p>
                            )}
                        </div>
                    </>
                )}

                {/* Proof of payment - shown for all manual methods */}
                {showProofUpload && (
                    <div className={clsx(
                        "rounded-xl border-2 border-dashed p-4 space-y-2 transition-colors",
                        proofFile ? "border-success bg-success-light/30" : "border-surface-200 bg-surface-50"
                    )}>
                        <div className="flex items-start gap-3">
                            <div className={clsx("w-9 h-9 rounded-lg flex items-center justify-center shrink-0",
                                proofFile ? "bg-success text-white" : "bg-surface-200 text-surface-500")}>
                                {proofFile
                                    ? <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                                    : <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>
                                }
                            </div>
                            <div className="flex-1 min-w-0">
                                <p className="text-xs font-semibold text-surface-900">
                                    Proof of Payment
                                    <span className="ml-1.5 text-2xs font-normal text-surface-400">(PDF or image, max 10 MB)</span>
                                    <span className="ml-1.5 text-2xs font-semibold text-amber-700">- required for approval</span>
                                </p>
                                {proofCompressing ? (
                                    <div className="flex items-center gap-1.5 mt-1">
                                        <svg className="w-3 h-3 animate-spin text-brand-500" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/></svg>
                                        <p className="text-2xs text-brand-600 font-medium">Compressing image…</p>
                                    </div>
                                ) : proofFile ? (
                                    <div className="flex items-center gap-2 mt-1">
                                        <p className="text-2xs text-success-dark font-medium truncate">{proofFile.name}</p>
                                        {proofOriginalSize > proofFile.size && (
                                            <span className="text-2xs text-surface-400 shrink-0">
                                                {Math.round(proofOriginalSize / 1024)}KB → {Math.round(proofFile.size / 1024)}KB
                                            </span>
                                        )}
                                        <button onClick={() => { setProofFile(null); setProofOriginalSize(0); }} className="text-2xs text-danger hover:underline shrink-0">Remove</button>
                                    </div>
                                ) : (
                                    <p className="text-2xs text-surface-400 mt-0.5">Attach a bank receipt, wire confirmation, or screenshot. The admin cannot approve without proof.</p>
                                )}
                            </div>
                        </div>
                        <input ref={proofInputRef} type="file" accept=".pdf,image/*" className="hidden"
                            onChange={e => { const f = e.target.files?.[0]; if (f) handleProofFileSelect(f); e.target.value = ""; }} />
                        {!proofFile && (
                            <button onClick={() => proofInputRef.current?.click()} className="w-full btn-secondary btn-sm">Choose File</button>
                        )}
                    </div>
                )}

                {/* Optional note */}
                <div>
                    <label className="label">Note <span className="text-surface-400">(optional)</span></label>
                    <input type="text" value={payNotes} onChange={(e) => setPayNotes(e.target.value)}
                        className="input" placeholder="e.g. Cash received at counter" />
                </div>

                {/* Submit button - hidden for M-Pesa (handled by panel buttons) */}
                {!isMpesaMethod && (
                    <div className="flex gap-3">
                        <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                        <button onClick={handleSubmit}
                            disabled={manualMutation.isPending || !canSubmit}
                            className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
                            {manualMutation.isPending
                                ? "Recording…"
                                : isPaystackMethod && paystackUrl ? "Confirm Paystack Payment"
                                : needsApproval ? "Submit for Approval" : "Record Payment"}
                        </button>
                    </div>
                )}
                {isMpesaMethod && (
                    <button onClick={onClose} className="btn-secondary w-full">Cancel</button>
                )}
            </div>
        </Modal>
    );
}



// ── Receipt / Invoice Modal ───────────────────────────────────────────────────
// Supports two modes:
//   "order"   - full thermal receipt showing all items, totals, tax breakdown,
//               payment details (incl. M-PESA TRN, cash tendered/change),
//               amount in words, savings, QR code - matches POS receipt format.
//   "payment" - individual payment receipt for a single payment record.

type ReceiptMode = "order" | "payment";

// ── Receipt helpers (shared with POS ReceiptModal) ────────────────────────────

/** The currency's unit and sub-unit names for the amount in words (Step 5): a USD receipt says Dollars. */
const CURRENCY_WORDS: Record<string, { unit: string; units: string; cent: string; cents: string }> = {
    KES: { unit: "Shilling", units: "Shillings", cent: "Cent",  cents: "Cents" },
    USD: { unit: "Dollar",   units: "Dollars",   cent: "Cent",  cents: "Cents" },
    ZMW: { unit: "Kwacha",   units: "Kwacha",    cent: "Ngwee", cents: "Ngwee" },
    GBP: { unit: "Pound",    units: "Pounds",    cent: "Penny", cents: "Pence" },
    EUR: { unit: "Euro",     units: "Euros",     cent: "Cent",  cents: "Cents" },
};

function receiptNumberToWords(amount: number, currency = "KES"): string {
    const w = CURRENCY_WORDS[currency.toUpperCase()] ?? { unit: currency.toUpperCase(), units: currency.toUpperCase(), cent: "Cent", cents: "Cents" };
    const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
        "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen",
        "Eighteen", "Nineteen"];
    const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
    function below1000(n: number): string {
        if (n === 0) return "";
        if (n < 20) return ones[n];
        if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : "");
        return ones[Math.floor(n / 100)] + " Hundred" + (n % 100 ? " And " + below1000(n % 100) : "");
    }
    const intPart = Math.floor(amount);
    const centsPart = Math.round((amount - intPart) * 100);
    if (intPart === 0 && centsPart === 0) return `Zero ${w.units} Only`;
    let words = "";
    if (intPart >= 1_000_000) words += below1000(Math.floor(intPart / 1_000_000)) + " Million ";
    if (intPart >= 1_000)     words += below1000(Math.floor((intPart % 1_000_000) / 1_000)) + " Thousand ";
    words += below1000(intPart % 1_000);
    words = words.trim() + " " + (intPart !== 1 ? w.units : w.unit);
    if (centsPart > 0) words += " And " + below1000(centsPart) + " " + (centsPart !== 1 ? w.cents : w.cent);
    return words.trim() + " Only";
}

function receiptBuildTaxBreakdown(items: any[], taxInclusive: boolean) {
    const groups: Record<string, { label: string; vatable: number; vat: number }> = {};
    for (const item of items) {
        const rate = item.tax_rate ?? 0;
        const code = rate > 0 ? "S" : "Z";
        if (!groups[code]) groups[code] = { label: rate > 0 ? `Standard Rated (${rate}%)` : "Zero Rated", vatable: 0, vat: 0 };
        const taxAmt = item.tax_amount ?? 0;
        const gross  = (item.unit_price ?? 0) * (item.quantity ?? 1)
                       - (item.discount_amount ?? 0)
                       + (taxInclusive ? 0 : taxAmt);
        groups[code].vatable += gross - taxAmt;
        groups[code].vat += taxAmt;
    }
    return Object.entries(groups).map(([code, g]) => ({ code, ...g }));
}

function receiptMaskPhone(phone?: string | null): string {
    if (!phone) return "";
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 6) return digits;
    return digits.slice(0, 4) + "XXXX" + digits.slice(-3);
}

function ReceiptQRCanvas({ value, size = 80 }: { value: string; size?: number }) {
    // Uses the QR Server API - no npm package required.
    const src = `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&margin=1&data=${encodeURIComponent(value)}`;
    return (
        <img
            src={src}
            alt="QR Code"
            width={size}
            height={size}
            style={{ imageRendering: "pixelated" }}
            onError={e => { (e.target as HTMLImageElement).style.display = "none"; }}
        />
    );
}

function ReceiptModal({ order, onClose, initialMode = "order", initialPaymentId }: {
    order: Order;
    onClose: () => void;
    initialMode?: ReceiptMode;
    initialPaymentId?: number;
}) {
    const [mode, setMode] = useState<ReceiptMode>(initialMode);
    const [selectedPaymentId, setSelectedPaymentId] = useState<number | null>(initialPaymentId ?? null);

    const payments = (order.payments ?? []) as any[];
    const paidPayments = payments.filter((p: any) => p.status === "paid");
    const selectedPayment = selectedPaymentId ? payments.find((p: any) => p.id === selectedPaymentId) : null;
    const cc = order.currency_code ?? "KES";

    const totalPaid = paidPayments.reduce((s: number, p: any) => s + countedNet(p), 0);
    const outstanding = Math.max(0, Number(order.total_amount ?? 0) - totalPaid);

    // Derived receipt values
    const totalItems = (order.items ?? []).reduce((s: number, i: any) => s + (i.quantity ?? 0), 0);
    const taxBreakdown = receiptBuildTaxBreakdown(order.items ?? [], order.prices_include_tax ?? true);
    const totalSavings = (order.items ?? []).reduce((s: number, i: any) => s + Number(i.discount_amount ?? 0), 0)
        + Number(order.discount_amount ?? 0);
    const mpesaPayments = paidPayments.filter((p: any) => p.payment_method === "mpesa" || p.payment_method === "m_pesa");
    const cashPayment   = paidPayments.find((p: any) => p.payment_method === "cash");
    const hasSplit      = paidPayments.length > 1;
    const qrValue = `${order.order_number}|${order.outlet_name ?? "Bethany House"}|${Number(order.total_amount ?? 0).toFixed(2)}|${order.created_at}`;

    const handlePrint = () => {
        const style = document.createElement("style");
        style.innerHTML = `
            @page { size: ${mode === "order" ? "80mm auto" : "A4"}; margin: ${mode === "order" ? "4mm" : "12mm"}; }
            @media print {
                html, body { width: ${mode === "order" ? "80mm" : "210mm"}; height: auto !important; background: white !important; }
                body * { visibility: hidden !important; }
                #order-receipt, #order-receipt * { visibility: visible !important; }
                #order-receipt {
                    position: fixed; left: 0; top: 0;
                    ${mode === "order"
                        ? "width: 72mm; font-size: 11px !important; padding: 0 !important; margin: 0 !important; max-width: 72mm !important;"
                        : "width: 100%; padding: 24px;"}
                }
                .no-print { display: none !important; }
                * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            }
        `;
        document.head.appendChild(style);
        window.print();
        document.head.removeChild(style);
    };

    // Inline style helpers to keep the receipt self-contained for printing
    const monoStyle: React.CSSProperties = {
        fontFamily: "'Courier New', Courier, monospace",
        fontSize: "11px",
        lineHeight: "1.4",
        color: "#000",
    };
    const centerStyle: React.CSSProperties = { textAlign: "center" };
    const rowStyle: React.CSSProperties = { display: "flex", justifyContent: "space-between" };
    const dashedBorder: React.CSSProperties = { borderTop: "1px dashed #000", marginTop: "3px", paddingTop: "3px" };
    const dividerStyle: React.CSSProperties = { borderBottom: "1px dashed #000", margin: "4px 0" };

    return (
        <Modal open title={mode === "order" ? "Receipt / Invoice" : "Payment Receipt"} onClose={onClose} size="lg">
            {/* ── Toolbar ── */}
            <div className="no-print px-5 py-3 border-b border-line flex items-center justify-between gap-3 flex-wrap">
                <div className="flex gap-1 bg-surface-100 rounded-lg p-1">
                    <button onClick={() => setMode("order")}
                        className={clsx("px-3 py-1 rounded-md text-xs font-semibold transition-all",
                            mode === "order" ? "bg-white shadow-sm text-surface-900" : "text-surface-500 hover:text-surface-700")}>
                        🧾 Receipt
                    </button>
                    <button onClick={() => setMode("payment")}
                        className={clsx("px-3 py-1 rounded-md text-xs font-semibold transition-all",
                            mode === "payment" ? "bg-white shadow-sm text-surface-900" : "text-surface-500 hover:text-surface-700")}>
                        📄 Payment Receipt
                    </button>
                </div>
                {mode === "payment" && paidPayments.length > 0 && (
                    <select value={selectedPaymentId ?? ""} onChange={e => setSelectedPaymentId(Number(e.target.value) || null)}
                        className="input text-xs py-1 w-auto min-w-[200px]">
                        <option value="">Select a payment…</option>
                        {paidPayments.map((p: any) => (
                            <option key={p.id} value={p.id}>
                                {receiptPaymentMethod(p.payment_method).label} - {fmt(p.amount, p.currency_code ?? cc)}
                                {p.paid_at ? ` (${new Date(p.paid_at).toLocaleDateString("en-KE")})` : ""}
                            </option>
                        ))}
                    </select>
                )}
                <button onClick={handlePrint} className="btn-secondary btn-sm gap-1.5 ml-auto">
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.056 48.056 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0" />
                    </svg>
                    Print
                </button>
            </div>

            <div className="overflow-y-auto max-h-[70vh]">
                <div id="order-receipt" style={{ ...monoStyle, padding: "16px", maxWidth: "80mm", margin: "0 auto" }}>

                    {/* ══════════════════════════════════════════════════
                        MODE: FULL THERMAL RECEIPT
                    ══════════════════════════════════════════════════ */}
                    {mode === "order" && (
                        <>
                            {/* Header */}
                            <div style={centerStyle}>
                                <p style={{ fontSize: "14px", fontWeight: "bold", letterSpacing: "0.1em", textTransform: "uppercase", margin: 0 }}>
                                    Bethany House
                                </p>
                                {order.outlet_name && <p style={{ fontWeight: "bold", margin: "2px 0 0" }}>{order.outlet_name}</p>}
                                <p style={{ margin: "1px 0 0", fontSize: "10px" }}>
                                    {new Date(order.created_at).toLocaleString("en-KE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}
                                </p>
                            </div>

                            <p style={{ ...centerStyle, ...dividerStyle, borderTop: "1px dashed #000", borderBottom: "1px dashed #000", padding: "2px 0", marginTop: "4px", fontSize: "10px" }}>
                                Sales Receipt
                            </p>

                            {/* Transaction info */}
                            <div style={{ fontSize: "10px", marginBottom: "4px" }}>
                                <div style={rowStyle}><span>Receipt #:</span><span style={{ fontWeight: "bold" }}>{order.order_number}</span></div>
                                {(order as any).register_number && (
                                    <div style={rowStyle}><span>Register:</span><span>{(order as any).register_number}</span></div>
                                )}
                                {order.order_type && (
                                    <div style={rowStyle}><span>Type:</span><span style={{ textTransform: "uppercase" }}>{order.order_type}</span></div>
                                )}
                                {order.customer_name && <div style={rowStyle}><span>Customer:</span><span>{order.customer_name}</span></div>}
                                {order.customer_phone && <div style={rowStyle}><span>Phone:</span><span>{order.customer_phone}</span></div>}
                                {(order as any).cashier_name && <div style={rowStyle}><span>Cashier:</span><span>{(order as any).cashier_name}</span></div>}
                            </div>

                            <p style={dividerStyle} />

                            {/* Items - CODE / DESCRIPTION / QTY / PRC / EXTENDED */}
                            <div style={{ fontSize: "9px", fontWeight: "bold", display: "flex", borderBottom: "1px solid #000", paddingBottom: "2px", marginBottom: "2px" }}>
                                <span style={{ flex: "0 0 28px" }}>CODE</span>
                                <span style={{ flex: 1 }}>DESCRIPTION</span>
                                <span style={{ flex: "0 0 24px", textAlign: "center" }}>QTY</span>
                                <span style={{ flex: "0 0 18px", textAlign: "center" }}>PRC</span>
                                <span style={{ flex: "0 0 52px", textAlign: "right" }}>EXTENDED</span>
                            </div>

                            <div style={{ marginBottom: "4px" }}>
                                {(order.items ?? []).map((item: any, i: number) => {
                                    const sku = item.sku ?? String(i + 1).padStart(3, "0");
                                    const taxCode = (item.tax_rate ?? 0) > 0 ? "S" : "Z";
                                    const subtotal = (item.unit_price ?? 0) * (item.quantity ?? 1)
                                        - (item.discount_amount ?? 0)
                                        + ((order.prices_include_tax ?? true) ? 0 : (item.tax_amount ?? 0));
                                    return (
                                        <div key={i} style={{ marginBottom: "4px" }}>
                                            <div style={{ display: "flex", alignItems: "flex-start" }}>
                                                <span style={{ flex: "0 0 28px", fontSize: "9px", color: "#555" }}>{String(sku).slice(-6)}</span>
                                                <span style={{ flex: 1, wordBreak: "break-word" }}>
                                                    {item.product_name}{item.variant_name ? ` (${item.variant_name})` : ""}
                                                </span>
                                                <span style={{ flex: "0 0 24px", textAlign: "center" }}>{item.quantity}</span>
                                                <span style={{ flex: "0 0 18px", textAlign: "center" }}>{taxCode}</span>
                                                <span style={{ flex: "0 0 52px", textAlign: "right" }}>{formatAmount(subtotal)}</span>
                                            </div>
                                            <div style={{ paddingLeft: "28px", fontSize: "9px", color: "#555" }}>
                                                {item.quantity} × {formatAmount(item.unit_price ?? 0)}
                                                {item.discount_amount > 0 && ` · DISC: -${formatAmount(item.discount_amount)}`}
                                                                        {(item as any).price_adjusted && (item as any).original_price && ` · ADJ from ${formatAmount((item as any).original_price)}`}
                                                {item.is_production_item && " · Made-to-Order"}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>

                            <p style={dividerStyle} />

                            {/* Totals */}
                            <div style={{ fontSize: "11px" }}>
                                <div style={rowStyle}><span>Subtotal</span><span>{formatAmount(order.subtotal ?? 0)}</span></div>
                                {(order.discount_amount ?? 0) > 0 && (
                                    <div style={rowStyle}><span>Discount</span><span>-{formatAmount(order.discount_amount)}</span></div>
                                )}
                                {(order.shipping_amount ?? 0) > 0 && (
                                    <div style={rowStyle}>
                                        <span>Shipping{order.shipping_method ? ` (${order.shipping_method})` : ""}</span>
                                        <span>{formatAmount(order.shipping_amount)}</span>
                                    </div>
                                )}
                                {(order.tax_amount ?? 0) > 0 && (
                                    <div style={rowStyle}>
                                        <span>Tax{order.prices_include_tax ? " (incl.)" : ""}</span>
                                        <span>{formatAmount(order.tax_amount)}</span>
                                    </div>
                                )}
                                <div style={{ ...rowStyle, ...dashedBorder, fontWeight: "bold", fontSize: "13px" }}>
                                    <span>Totals</span>
                                    <span>{formatAmount(order.total_amount ?? 0)}</span>
                                </div>
                            </div>

                            <p style={dividerStyle} />

                            {/* Payments */}
                            <div style={{ fontSize: "11px" }}>
                                {hasSplit ? (
                                    paidPayments.map((p: any, i: number) => (
                                        <div key={i}>
                                            <div style={rowStyle}>
                                                <span style={{ textTransform: "uppercase" }}>{(p.payment_method ?? "other").replace(/_/g, " ")}</span>
                                                <span>{formatAmount(p.amount)}</span>
                                            </div>
                                            {(p.payment_method === "mpesa" || p.payment_method === "m_pesa") && p.provider_reference && (
                                                <div style={{ paddingLeft: "8px", fontSize: "9px", color: "#555" }}>
                                                    <div>TRN #: {p.provider_reference}</div>
                                                    {order.customer_phone && <div>Cell: {receiptMaskPhone(order.customer_phone)}</div>}
                                                    <div>Amount: {formatAmount(p.amount)}</div>
                                                </div>
                                            )}
                                            {p.payment_method === "cash" && p.cash_received > 0 && (
                                                <div style={{ paddingLeft: "8px", fontSize: "10px" }}>
                                                    <div style={rowStyle}><span>Tendered</span><span>{formatAmount(p.cash_received)}</span></div>
                                                    <div style={{ ...rowStyle, fontWeight: "bold" }}><span>Change</span><span>{formatAmount(p.change_given ?? 0)}</span></div>
                                                </div>
                                            )}
                                        </div>
                                    ))
                                ) : paidPayments[0] ? (
                                    <>
                                        <div style={rowStyle}><span>Tendered</span><span>{formatAmount(order.total_amount ?? 0)}</span></div>
                                        <div style={rowStyle}><span>Change</span><span>{formatAmount(cashPayment?.change_given ?? 0)}</span></div>
                                        <div style={{ ...rowStyle, marginTop: "2px" }}>
                                            <span style={{ textTransform: "uppercase" }}>{(paidPayments[0].payment_method ?? "").replace(/_/g, " ")}</span>
                                            <span>{formatAmount(order.total_amount ?? 0)}</span>
                                        </div>
                                    </>
                                ) : (
                                    <p style={{ color: "#888", fontStyle: "italic" }}>No payments recorded yet.</p>
                                )}

                                {/* M-PESA block (single mpesa payment) */}
                                {!hasSplit && mpesaPayments.length === 1 && mpesaPayments[0].provider_reference && (
                                    <>
                                        <p style={{ ...centerStyle, ...dividerStyle, fontSize: "10px" }} />
                                        <p style={{ ...centerStyle, fontSize: "10px", margin: "2px 0" }}>----Mobile Payment Information----</p>
                                        <div style={{ fontSize: "10px" }}>
                                            <div style={rowStyle}><span>TRN #</span><span style={{ fontWeight: "bold" }}>{mpesaPayments[0].provider_reference}</span></div>
                                            {order.customer_phone && <div style={rowStyle}><span>Cell</span><span>{receiptMaskPhone(order.customer_phone)}</span></div>}
                                            <div style={rowStyle}><span>Amount</span><span>{formatAmount(order.total_amount ?? 0)}</span></div>
                                        </div>
                                    </>
                                )}

                                {/* Cash tendered / change (single cash) */}
                                {!hasSplit && cashPayment && (cashPayment.cash_received ?? 0) > 0 && (
                                    <>
                                        <p style={dividerStyle} />
                                        <div style={rowStyle}><span>Cash Received</span><span>{cc} {formatAmount(cashPayment.cash_received)}</span></div>
                                        <div style={{ ...rowStyle, fontWeight: "bold" }}><span>Change</span><span>{cc} {formatAmount(cashPayment.change_given ?? 0)}</span></div>
                                    </>
                                )}

                                {outstanding > 0.01 && (
                                    <>
                                        <p style={dividerStyle} />
                                        <div style={{ ...rowStyle, fontWeight: "bold" }}><span>BALANCE DUE</span><span>{cc} {formatAmount(outstanding)}</span></div>
                                    </>
                                )}
                                {outstanding <= 0.01 && paidPayments.length > 0 && (
                                    <p style={{ ...centerStyle, fontWeight: "bold", color: "#16a34a", margin: "4px 0" }}>✓ FULLY PAID</p>
                                )}
                            </div>

                            <p style={dividerStyle} />

                            {/* Item count */}
                            <div style={{ fontSize: "10px" }}>
                                <div style={rowStyle}>
                                    <span>TOTAL ITEMS: {totalItems}</span>
                                    <span>Prices incl. taxes where applicable</span>
                                </div>
                            </div>

                            {/* Tax breakdown */}
                            {taxBreakdown.length > 0 && (
                                <div style={{ fontSize: "10px", marginTop: "4px" }}>
                                    <div style={{ fontWeight: "bold", marginBottom: "2px" }}>TAX DETAILS</div>
                                    <div style={{ display: "flex", gap: "4px", fontWeight: "bold", borderBottom: "1px solid #000", paddingBottom: "1px", marginBottom: "2px" }}>
                                        <span style={{ flex: "0 0 20px" }}>CODE</span>
                                        <span style={{ flex: 1, textAlign: "right" }}>VATABLE AMT</span>
                                        <span style={{ flex: "0 0 60px", textAlign: "right" }}>VAT AMT</span>
                                    </div>
                                    {taxBreakdown.map(({ code, vatable, vat }) => (
                                        <div key={code} style={{ display: "flex", gap: "4px" }}>
                                            <span style={{ flex: "0 0 20px" }}>{code}</span>
                                            <span style={{ flex: 1, textAlign: "right" }}>{formatAmount(vatable)}</span>
                                            <span style={{ flex: "0 0 60px", textAlign: "right" }}>{formatAmount(vat)}</span>
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* Savings */}
                            {totalSavings > 0 && (
                                <>
                                    <p style={{ ...centerStyle, borderTop: "1px dashed #000", borderBottom: "1px dashed #000", margin: "4px 0", padding: "2px 0", fontSize: "10px" }}>
                                        =========== PROMOTION ===========
                                    </p>
                                    <p style={{ ...centerStyle, fontSize: "10px", fontWeight: "bold", margin: "2px 0" }}>
                                        You have SAVED {cc} {formatAmount(totalSavings)}
                                    </p>
                                    <p style={{ ...centerStyle, borderBottom: "1px dashed #000", margin: "4px 0", fontSize: "10px" }}>
                                        =========== PROMOTION ===========
                                    </p>
                                </>
                            )}

                            {/* Amount in words */}
                            <p style={{ fontSize: "10px", fontWeight: "bold", ...centerStyle, margin: "4px 0", textTransform: "uppercase" }}>
                                {receiptNumberToWords(order.total_amount ?? 0, order.currency_code ?? "KES")}
                            </p>

                            {/* Cashier */}
                            {(order as any).cashier_name && (
                                <p style={{ ...centerStyle, fontSize: "10px", margin: "2px 0" }}>
                                    You were served by: <strong>{((order as any).cashier_name as string).toUpperCase()}</strong>
                                </p>
                            )}

                            <p style={{ ...centerStyle, fontSize: "10px", fontStyle: "italic", margin: "2px 0" }}>
                                ---MORE SAVINGS. BETTER LIVING---
                            </p>

                            <p style={dividerStyle} />

                            {/* Footer */}
                            <ReceiptTerms />

                            {/* QR Code */}
                            <div style={{ ...centerStyle, marginTop: "8px" }}>
                                <ReceiptQRCanvas value={qrValue} size={80} />
                                <div style={{ fontSize: "9px", marginTop: "4px", color: "#555" }}>
                                    <div>Receipt No: {order.order_number}</div>
                                    {order.outlet_name && <div>Outlet: {order.outlet_name}</div>}
                                </div>
                            </div>
                        </>
                    )}

                    {/* ══════════════════════════════════════════════════
                        MODE: INDIVIDUAL PAYMENT RECEIPT
                    ══════════════════════════════════════════════════ */}
                    {mode === "payment" && (
                        <>
                            {/* Header */}
                            <div style={centerStyle}>
                                <p style={{ fontSize: "14px", fontWeight: "bold", letterSpacing: "0.1em", textTransform: "uppercase", margin: 0 }}>Bethany House</p>
                                {order.outlet_name && <p style={{ margin: "2px 0 0", fontWeight: "bold" }}>{order.outlet_name}</p>}
                                <p style={{ margin: "1px 0 0", fontSize: "10px" }}>
                                    {new Date(order.created_at).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}
                                </p>
                            </div>
                            <p style={dividerStyle} />

                            {!selectedPayment ? (
                                <p style={{ ...centerStyle, color: "#888", fontStyle: "italic", padding: "16px 0" }}>
                                    {paidPayments.length === 0
                                        ? "No payments recorded for this order yet."
                                        : "Select a payment above to generate its receipt."}
                                </p>
                            ) : (
                                <>
                                    <div style={{ fontSize: "10px", marginBottom: "4px" }}>
                                        <div style={rowStyle}><span>Order #:</span><span style={{ fontWeight: "bold" }}>{order.order_number}</span></div>
                                        {order.customer_name && <div style={rowStyle}><span>Customer:</span><span>{order.customer_name}</span></div>}
                                        {order.customer_phone && <div style={rowStyle}><span>Phone:</span><span>{order.customer_phone}</span></div>}
                                    </div>
                                    <p style={dividerStyle} />

                                    <div style={{ fontSize: "11px" }}>
                                        <p style={{ fontWeight: "bold", fontSize: "9px", textTransform: "uppercase", letterSpacing: "0.05em", margin: "0 0 3px" }}>Payment Details</p>
                                        <div style={rowStyle}><span>Method</span><span style={{ textTransform: "uppercase" }}>{(selectedPayment.payment_method ?? "").replace(/_/g, " ")}</span></div>
                                        {selectedPayment.paid_at && (
                                            <div style={rowStyle}>
                                                <span>Date</span>
                                                <span>{new Date(selectedPayment.paid_at).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</span>
                                            </div>
                                        )}
                                        {selectedPayment.provider_reference && (
                                            <div style={rowStyle}><span>Reference</span><span style={{ fontFamily: "monospace" }}>{selectedPayment.provider_reference}</span></div>
                                        )}
                                        {selectedPayment.phone_number && (
                                            <div style={rowStyle}><span>Phone</span><span>{receiptMaskPhone(selectedPayment.phone_number)}</span></div>
                                        )}
                                        {selectedPayment.cash_received > 0 && (
                                            <>
                                                <div style={rowStyle}><span>Cash Received</span><span>{cc} {formatAmount(selectedPayment.cash_received)}</span></div>
                                                <div style={rowStyle}><span>Change Given</span><span>{cc} {formatAmount(selectedPayment.change_given ?? 0)}</span></div>
                                            </>
                                        )}
                                        <div style={{ ...rowStyle, ...dashedBorder, fontWeight: "bold" }}>
                                            <span>AMOUNT PAID</span>
                                            <span>{cc} {formatAmount(selectedPayment.amount)}</span>
                                        </div>
                                    </div>
                                    <p style={dividerStyle} />

                                    <div style={{ fontSize: "11px" }}>
                                        <div style={rowStyle}><span>Order Total</span><span>{fmt(order.total_amount, cc)}</span></div>
                                        <div style={rowStyle}><span>Total Paid</span><span>{fmt(totalPaid, cc)}</span></div>
                                        {outstanding > 0.01 && <div style={{ ...rowStyle, fontWeight: "bold" }}><span>Balance Due</span><span>{fmt(outstanding, cc)}</span></div>}
                                        {outstanding <= 0.01 && (
                                            <p style={{ ...centerStyle, fontWeight: "bold", color: "#16a34a", margin: "4px 0" }}>✓ FULLY PAID</p>
                                        )}
                                    </div>

                                    {/* QR for individual payment */}
                                    <p style={dividerStyle} />
                                    <div style={{ ...centerStyle, marginTop: "8px" }}>
                                        <ReceiptQRCanvas value={`${order.order_number}|PMT-${selectedPayment.id}|${Number(selectedPayment.amount ?? 0).toFixed(2)}`} size={72} />
                                    </div>
                                </>
                            )}

                            <p style={dividerStyle} />
                            <ReceiptTerms thanks="Thank you for choosing Bethany House!" />
                        </>
                    )}
                </div>
            </div>

            <div className="no-print p-4 border-t border-line flex gap-2">
                <button onClick={onClose} className="btn-secondary flex-1">Close</button>
            </div>
        </Modal>
    );
}

// ── Proof of Payment Upload Button ───────────────────────────────────────────
// Used inline on payment rows for international orders pending admin approval.

function ProofUploadButton({ paymentId, onDone }: { paymentId: number; onDone: () => void }) {
    const toast    = useToastStore();
    const inputRef = useRef<HTMLInputElement>(null);

    const mutation = useMutation({
        mutationFn: async (file: File) => {
            let fileToUpload = file;
            if (file.type.startsWith("image/")) {
                const { compressImage } = await import("@/utils/compressImage");
                fileToUpload = await compressImage(file).catch(() => file);
            }
            const form = new FormData();
            form.append("proof", fileToUpload);
            return import("@/api/client").then(({ api }) =>
                api.post(`/v1/admin/payments/${paymentId}/upload-proof`, form, {
                    headers: { "Content-Type": "multipart/form-data" },
                }).then(r => r.data)
            );
        },
        onSuccess: () => { toast.success("Proof uploaded - awaiting admin review"); onDone(); },
        onError:   (e: any) => toast.error(e.message ?? "Upload failed"),
    });

    return (
        <>
            <input ref={inputRef} type="file" accept=".pdf,image/*" className="hidden"
                onChange={e => {
                    const f = e.target.files?.[0];
                    if (f) mutation.mutate(f);
                    e.target.value = "";
                }} />
            <button
                onClick={() => inputRef.current?.click()}
                disabled={mutation.isPending}
                className="inline-flex items-center gap-1 text-2xs font-medium text-brand-600 hover:underline disabled:opacity-50">
                {mutation.isPending ? "Uploading…" : (
                    <>
                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                        </svg>
                        Upload Proof
                    </>
                )}
            </button>
        </>
    );
}

// ── Main Page ─────────────────────────────────────────────────────────────────

// ── Production Orders Section ─────────────────────────────────────────────────
// Expandable list of production orders with inline drawer for details + chat

function ProductionOrdersSection({ productionOrders, PROD_CFG }: {
    productionOrders: any[];
    PROD_CFG: Record<string, { label: string; cls: string; dot: string }>;
}) {
    const [expandedId, setExpandedId] = useState<number | null>(null);

    return (
        <div>
            <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-3">Production Orders</p>
            <div className="space-y-2">
                {productionOrders.map((po) => {
                    const sc = PROD_CFG[po.status] ?? PROD_CFG.draft;
                    const isOverdue = po.due_date && new Date(po.due_date) < new Date()
                        && !["completed", "cancelled"].includes(po.status);
                    const isExpanded = expandedId === po.id;
                    return (
                        <div key={po.id}>
                            {/* Row */}
                            <button
                                onClick={() => setExpandedId(isExpanded ? null : po.id)}
                                className={clsx(
                                    "w-full flex items-center gap-4 py-3 px-2 -mx-2 rounded-xl transition-colors text-left",
                                    isExpanded ? "bg-brand-50" : "hover:bg-surface-50"
                                )}>
                                {/* Status dot */}
                                <div className={clsx("w-2 h-2 rounded-full shrink-0", sc.dot)} />

                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <span className="font-mono text-sm font-bold text-surface-900">{po.order_number}</span>
                                        <span className={clsx("text-2xs font-semibold px-2 py-0.5 rounded-full", sc.cls)}>{sc.label}</span>
                                        {isOverdue && <span className="text-2xs font-bold text-danger">⚠ Overdue</span>}
                                    </div>
                                    <p className="text-xs text-surface-500 mt-0.5">
                                        {po.product_name} · Qty: {po.quantity}
                                        {po.due_date && !isOverdue && ` · Due ${new Date(po.due_date).toLocaleDateString("en-KE", { dateStyle: "medium" })}`}
                                    </p>
                                </div>

                                {/* Expand indicator */}
                                <div className="flex items-center gap-2 shrink-0">
                                    {(po.measurements || po.specifications || po.notes) && (
                                        <span className="text-2xs text-brand-500 font-medium">Has details</span>
                                    )}
                                    <svg className={clsx("w-4 h-4 text-surface-400 transition-transform", isExpanded && "rotate-180")}
                                        fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5"/>
                                    </svg>
                                </div>
                            </button>

                            {/* Inline drawer */}
                            {isExpanded && (
                                <div className="mt-2 mb-1">
                                    <ProductionOrderDrawer po={po} onClose={() => setExpandedId(null)} />
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
            {productionOrders.some(po => po.status === "draft") && (
                <p className="mt-2 text-2xs text-warning-dark bg-warning-light rounded-lg px-3 py-2">
                    ⚠ Draft production orders must be confirmed in the Production module before work begins.
                </p>
            )}
        </div>
    );
}

// ── Production Order Detail Drawer ───────────────────────────────────────────
// Shows full specs, measurements, notes + real-time activity/chat thread for a
// single production order. The chat is identical to ProductionOrderDetailPage —
// it uses the same channel API, Reverb real-time updates, @mention and # entity
// tagging, and CommsHub deep-link.

// ── Mini hooks for mention + entity search ────────────────────────────────────

function useThreadStaffSearch(query: string) {
    return useQuery({
        queryKey: ["thread-staff-search", query],
        queryFn: () => commentApi.searchUsers(query).then(r => r.users),
        staleTime: 15_000,
        placeholderData: [] as MentionUser[],
    });
}

function useThreadEntitySearch(query: string, enabled: boolean) {
    return useQuery({
        queryKey: ["thread-entity-search", query],
        queryFn: () => channelApi.entitySearch(query),
        staleTime: 10_000,
        placeholderData: { results: [] as EntitySearchResult[] },
        enabled: enabled && query.length >= 1,
    });
}

// ── Mention popup ─────────────────────────────────────────────────────────────

function ThreadMentionPopup({ query, onSelect }: { query: string; onSelect: (u: MentionUser) => void }) {
    const { data: users = [] } = useThreadStaffSearch(query);
    if (!users.length) return null;
    return (
        <div className="absolute bottom-full left-0 mb-1 w-56 bg-white rounded-xl border border-surface-200 shadow-xl py-1 z-50 max-h-40 overflow-y-auto">
            {users.map(u => (
                <button key={u.id} onMouseDown={e => { e.preventDefault(); onSelect(u); }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-surface-50 text-left">
                    <div className="w-6 h-6 rounded-full bg-brand-100 flex items-center justify-center text-brand-700 text-2xs font-bold shrink-0">
                        {u.initials}
                    </div>
                    <div className="min-w-0">
                        <p className="text-xs font-semibold text-surface-800 truncate">{u.name}</p>
                        {u.email && <p className="text-2xs text-surface-400 truncate">{u.email}</p>}
                    </div>
                </button>
            ))}
        </div>
    );
}

// ── Entity popup ──────────────────────────────────────────────────────────────

const ENTITY_STATUS_COLOURS: Record<string, string> = {
    pending: "bg-surface-100 text-surface-500", processing: "bg-brand-50 text-brand-700",
    completed: "bg-success-50 text-success-700", shipped: "bg-info-50 text-info-700",
    delivered: "bg-success-50 text-success-700", cancelled: "bg-danger-50 text-danger-700",
    draft: "bg-surface-100 text-surface-500", in_progress: "bg-brand-50 text-brand-700",
};
const entityStatusCls = (s: string) => ENTITY_STATUS_COLOURS[s] ?? "bg-surface-100 text-surface-500";

function ThreadEntityPopup({ query, onSelect, onDismiss }: {
    query: string; onSelect: (e: EntitySearchResult) => void; onDismiss: () => void;
}) {
    const { data } = useThreadEntitySearch(query, true);
    const results  = data?.results ?? [];
    return (
        <div className="absolute bottom-full left-0 mb-1 w-72 bg-white rounded-xl border border-surface-200 shadow-xl py-1 z-50 max-h-60 overflow-y-auto">
            <div className="flex items-center justify-between px-3 pt-1.5 pb-1">
                <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest">Tag order or production</p>
                <button onMouseDown={e => { e.preventDefault(); onDismiss(); }}
                    className="text-surface-500 hover:text-surface-500 p-0.5 rounded">
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                    </svg>
                </button>
            </div>
            {results.length === 0 ? (
                <p className="text-xs text-surface-400 px-3 py-2">{query.length < 1 ? "Type to search…" : "No results"}</p>
            ) : results.map(r => (
                <button key={`${r.type}:${r.id}`}
                    onMouseDown={e => { e.preventDefault(); onSelect(r); }}
                    className="w-full flex items-start gap-2.5 px-3 py-2 hover:bg-surface-50 text-left transition-colors">
                    <div className={clsx("mt-0.5 w-6 h-6 rounded-md flex items-center justify-center shrink-0",
                        r.type === "order" ? "bg-brand-50" : "bg-accent-50")}>
                        {r.type === "order"
                            ? <svg className="w-3.5 h-3.5 text-brand-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
                            : <svg className="w-3.5 h-3.5 text-accent-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18"/></svg>
                        }
                    </div>
                    <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-bold text-surface-900 font-mono">{r.label}</span>
                            <span className={clsx("text-2xs px-1.5 py-0.5 rounded-full font-medium", entityStatusCls(r.status))}>
                                {r.status.replace(/_/g, " ")}
                            </span>
                        </div>
                        <p className="text-2xs text-surface-500 truncate mt-0.5">{r.subtitle}</p>
                    </div>
                </button>
            ))}
        </div>
    );
}

// ── Message body renderer (mentions + entity chips) ───────────────────────────

function ThreadMessageBody({ body, linkedEntities, isOwn }: {
    body: string; linkedEntities?: LinkedEntity[]; isOwn: boolean;
}) {
    // Render @[Name](user:id) and #[Label](entity:type:id) tokens as chips
    const parts: React.ReactNode[] = [];
    const re = /(@\[([^\]]+)\]\(user:\d+\)|#\[([^\]]+)\]\(entity:[^)]+\))/g;
    let last = 0; let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
        if (m.index > last) parts.push(body.slice(last, m.index));
        const raw = m[0];
        if (raw.startsWith("@")) {
            const name = m[2];
            parts.push(<span key={m.index} className={clsx("inline-flex items-center gap-0.5 font-semibold rounded px-0.5", isOwn ? "text-white/90" : "text-brand-700")}>@{name}</span>);
        } else {
            const label = m[3];
            const entity = linkedEntities?.find(e => body.includes(`entity:${e.type}:${e.id}`));
            const href   = entity?.type === "order" ? `/sales/orders/${entity.id}` : entity ? `/production/orders/${entity.id}` : undefined;
            const chip = (
                <span key={m.index} className={clsx("inline-flex items-center gap-1 text-2xs font-semibold rounded-full px-1.5 py-0.5 border",
                    isOwn ? "bg-white/20 border-white/30 text-white" : "bg-accent-50 border-accent-200 text-accent-700")}>
                    #{label}
                    {href && <svg className="w-2.5 h-2.5 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>}
                </span>
            );
            parts.push(href ? <a key={m.index} href={href}>{chip}</a> : chip);
        }
        last = m.index + raw.length;
    }
    if (last < body.length) parts.push(body.slice(last));
    return <span className="text-xs whitespace-pre-wrap leading-relaxed">{parts}</span>;
}

// ── Real-time channel thread (per production order) ───────────────────────────

function ProductionOrderChannelThread({ poId }: { poId: number }) {
    const auth  = useAuthStore();
    const toast = useToastStore();
    const qc    = useQueryClient();
    const [body, setBody]           = useState("");
    const [channel, setChannel]     = useState<Channel | null>(null);
    const [messages, setMessages]   = useState<ChannelMessage[]>([]);
    const [loadingCh, setLoadingCh] = useState(true);
    const [sending, setSending]     = useState(false);
    const [mentionQ, setMentionQ]   = useState<string | null>(null);
    const [mentionStart, setMentionStart] = useState(0);
    const [entityQ, setEntityQ]     = useState<string | null>(null);
    const [entityStart, setEntityStart]   = useState(0);
    // Non-member mention guard
    const [pendingMention, setPendingMention] = useState<MentionUser | null>(null);
    const [channelMemberIds, setChannelMemberIds] = useState<Set<number>>(new Set());
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const bottomRef   = useRef<HTMLDivElement>(null);

    const currentUserId = (auth.user as any)?.id;
    const AVATAR_COLORS = ["bg-brand-500","bg-info-600","bg-success-600","bg-accent-600","bg-amber-600","bg-danger-500","bg-info-800","bg-accent-800"];
    const avatarColor = (id: number) => AVATAR_COLORS[id % AVATAR_COLORS.length];
    const fmtTime = (ts: string) => new Date(ts).toLocaleString("en-KE", { dateStyle: "short", timeStyle: "short" });
    const scrollBottom = (behavior: ScrollBehavior = "smooth") =>
        setTimeout(() => bottomRef.current?.scrollIntoView({ behavior }), 80);

    // 1. Find-or-create context channel
    useEffect(() => {
        let cancelled = false;
        setLoadingCh(true);
        channelApi.findOrCreateContext("production_order", poId)
            .then(res => {
                if (cancelled) return;
                const ch = res.channel;
                setChannel(ch);
                channelApi.get(ch.id).then(d => {
                    if (cancelled) return;
                    const members = Array.isArray(d.channel.members)
                        ? (d.channel.members as any[]).map((m: any) => m.id as number)
                        : [];
                    setChannelMemberIds(new Set(members));
                }).catch(() => {});
                return channelApi.messages(ch.id).then(r => {
                    if (cancelled) return;
                    setMessages(r.messages);
                    scrollBottom("auto");
                });
            })
            .catch(() => { if (!cancelled) toast.error("Could not load activity thread"); })
            .finally(() => { if (!cancelled) setLoadingCh(false); });
        return () => { cancelled = true; };
    }, [poId]);

    // 2. Subscribe to real-time messages
    useEffect(() => {
        if (!channel) return;
        subscribeToChannel(channel.id, (raw) => {
            const msg = raw as unknown as ChannelMessage;
            setMessages(prev => prev.find(m => m.id === msg.id) ? prev : [...prev, msg]);
            scrollBottom();
        });
        return () => {
            try { getEcho().leave(`channel.${channel.id}`); } catch { /* ignore */ }
        };
    }, [channel?.id]);

    // ── Composer handlers ────────────────────────────────────────────────────

    const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        const val = e.target.value;
        setBody(val);
        const cursor = e.target.selectionStart;
        const before = val.slice(0, cursor);
        const at = before.match(/@([^@\n]*)$/);
        if (at) { setMentionQ(at[1]); setMentionStart(cursor - at[0].length); setEntityQ(null); }
        else {
            setMentionQ(null);
            const hash = before.match(/#([^#\n]*)$/);
            if (hash) { setEntityQ(hash[1]); setEntityStart(cursor - hash[0].length); }
            else setEntityQ(null);
        }
    };

    const doInsertMention = (u: MentionUser) => {
        const before = body.slice(0, mentionStart);
        const after  = body.slice(textareaRef.current?.selectionStart ?? mentionStart);
        setBody(before + `@[${u.name}](user:${u.id})` + (after && !after.startsWith(" ") ? " " : "") + after);
        setMentionQ(null);
        setTimeout(() => {
            textareaRef.current?.focus();
        }, 0);
    };

    const insertMention = (u: MentionUser) => {
        if (channelMemberIds.size > 0 && !channelMemberIds.has(u.id)) {
            setMentionQ(null);
            setPendingMention(u);
            return;
        }
        doInsertMention(u);
    };

    const insertEntity = (entity: EntitySearchResult) => {
        const token  = `#[${entity.label}](entity:${entity.type}:${entity.id})`;
        const before = body.slice(0, entityStart);
        const after  = body.slice(textareaRef.current?.selectionStart ?? entityStart);
        setBody(before + token + (after && !after.startsWith(" ") ? " " : "") + after);
        setEntityQ(null);
        setTimeout(() => {
            textareaRef.current?.focus();
        }, 0);
    };

    const handleSend = async () => {
        if (!channel || !body.trim() || sending) return;
        setSending(true);
        try {
            const res = await channelApi.send(channel.id, { body: body.trim() });
            setMessages(prev => [...prev, res.message]);
            setBody("");
            scrollBottom();
            qc.invalidateQueries({ queryKey: ["channels"] });
        } catch (e: any) {
            toast.error(e?.message ?? "Failed to send");
        } finally {
            setSending(false);
        }
    };

    const handleKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === "Escape") { setMentionQ(null); setEntityQ(null); return; }
        if (e.key === "Enter" && !e.shiftKey && mentionQ === null && entityQ === null && body.trim()) {
            e.preventDefault(); handleSend();
        }
    };

    if (loadingCh) return <div className="flex justify-center py-8"><Spinner /></div>;

    return (
        <>
        <div className="flex flex-col" style={{ minHeight: 360 }}>
            {/* CommsHub deep-link */}
            {channel && (
                <div className="pb-2 shrink-0">
                    <p className="text-2xs text-surface-400">
                        Messages here also appear in{" "}
                        <Link to={`/comms/${channel.id}`} className="text-brand-500 hover:underline font-medium">
                            CommsHub → {channel.name}
                        </Link>
                    </p>
                </div>
            )}

            {/* Messages */}
            <div className="flex-1 overflow-y-auto px-1 py-2 space-y-3" style={{ maxHeight: 380 }}>
                {messages.length === 0 ? (
                    <div className="text-center py-10 text-surface-500">
                        <svg className="w-10 h-10 mx-auto mb-2 opacity-40" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                        </svg>
                        <p className="text-sm font-medium text-surface-400">No messages yet</p>
                        <p className="text-xs text-surface-500 mt-1">Start the conversation below</p>
                    </div>
                ) : messages.map(msg => {
                    if (msg.type === "system") return (
                        <div key={msg.id} className="flex items-center gap-2 text-2xs text-surface-400 py-1">
                            <div className="flex-1 h-px bg-surface-100" />
                            <span>{msg.body}</span>
                            <div className="flex-1 h-px bg-surface-100" />
                        </div>
                    );
                    const isOwn = msg.user?.id === currentUserId;
                    return (
                        <div key={msg.id} className={clsx("flex gap-2.5", isOwn && "flex-row-reverse")}>
                            {msg.user ? (
                                <div className={clsx("w-7 h-7 rounded-full flex items-center justify-center text-white text-2xs font-bold shrink-0 mt-0.5", avatarColor(msg.user.id))}>
                                    {msg.user.initials}
                                </div>
                            ) : (
                                <div className="w-7 h-7 rounded-full bg-surface-200 shrink-0 mt-0.5" />
                            )}
                            <div className={clsx("flex flex-col gap-0.5 max-w-[78%]", isOwn && "items-end")}>
                                <div className={clsx("flex items-center gap-1.5 px-0.5", isOwn && "flex-row-reverse")}>
                                    <span className="text-2xs font-semibold text-surface-700">{msg.user?.name ?? "System"}</span>
                                    <span className="text-2xs text-surface-500">{fmtTime(msg.created_at)}</span>
                                </div>
                                <div className={clsx(
                                    "px-3 py-2 rounded-2xl",
                                    isOwn ? "bg-brand-500 text-white rounded-tr-sm" : "bg-surface-100 text-surface-900 rounded-tl-sm"
                                )}>
                                    <ThreadMessageBody body={msg.body} linkedEntities={msg.linked_entities} isOwn={isOwn} />
                                </div>
                            </div>
                        </div>
                    );
                })}
                <div ref={bottomRef} />
            </div>

            {/* Composer */}
            <div className="border-t border-line p-3 bg-surface-50 rounded-b-xl shrink-0">
                <div className="relative">
                    {mentionQ !== null && <ThreadMentionPopup query={mentionQ} onSelect={insertMention} />}
                    {entityQ  !== null && <ThreadEntityPopup  query={entityQ}  onSelect={insertEntity}  onDismiss={() => setEntityQ(null)} />}
                    <div className="flex gap-2 items-end bg-white rounded-xl border border-surface-200 focus-within:border-brand-400 focus-within:ring-1 focus-within:ring-brand-200 px-3 py-2">
                        {/* Rich composer: transparent textarea + visual mirror overlay.
                            Scroll box outside, an inner relative box sized by the mirror,
                            textarea at inset-0 of THAT box — so the textarea is as tall as
                            the mirror however many lines there are. Inset to the scroll box
                            it stopped at the max height while the mirror kept growing, then
                            scrolled inside itself and drew the caret a line above the text
                            (same defect as the Messages composer, 22 Oct 2026). */}
                        <div className="flex-1 self-center min-w-0 max-h-28 overflow-y-auto">
                          <div className="relative">
                            {/* Mirror drives the box height; textarea is absolute overlay */}
                            <div aria-hidden="true"
                                className="composer-mirror pointer-events-none text-xs leading-5 whitespace-pre-wrap break-words select-none w-full"
                                style={{ wordBreak: "break-word", minHeight: "20px" }}>
                                {body
                                    ? parseBodyToNodes(body)
                                    : <span className="text-surface-400">Message… (Enter to send · @ mention · # tag order)</span>
                                }
                                <span className="select-none">{"​"}</span>
                            </div>
                            <textarea
                                ref={textareaRef}
                                value={body}
                                onChange={handleChange}
                                onKeyDown={handleKey}
                                rows={1}
                                className="absolute inset-0 w-full text-xs leading-5 bg-transparent resize-none outline-none focus:outline-none focus:ring-0 border-0 shadow-none overflow-hidden"
                                style={{ color: "transparent", caretColor: "rgb(15 23 42)" }}
                            />
                          </div>
                        </div>
                        <button onClick={handleSend} disabled={!body.trim() || sending}
                            className="shrink-0 w-8 h-8 rounded-xl bg-brand-600 text-white flex items-center justify-center hover:bg-brand-700 disabled:opacity-40 transition-colors self-end">
                            {sending
                                ? <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                                : <svg className="w-3.5 h-3.5 rotate-90" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/></svg>
                            }
                        </button>
                    </div>
                </div>
                {!body && (
                    <div className="flex items-center gap-3 px-1 pt-1.5">
                        <span className="flex items-center gap-1 text-2xs text-surface-500">
                            <kbd className="px-1 py-0.5 rounded bg-surface-100 text-surface-400 font-mono text-2xs border border-surface-200 leading-none">@</kbd>
                            mention people
                        </span>
                        <span className="text-surface-200 text-2xs select-none">·</span>
                        <span className="flex items-center gap-1 text-2xs text-surface-500">
                            <kbd className="px-1 py-0.5 rounded bg-surface-100 text-surface-400 font-mono text-2xs border border-surface-200 leading-none">#</kbd>
                            tag an order
                        </span>
                        <span className="text-surface-200 text-2xs select-none">·</span>
                        <span className="text-2xs text-surface-500">visible in CommsHub</span>
                    </div>
                )}
            </div>
        </div>

        {/* Non-member @mention prompt */}
        {pendingMention && channel && (
            <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/40 p-4"
                onMouseDown={e => { if (e.target === e.currentTarget) setPendingMention(null); }}>
                <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5 flex flex-col gap-4">
                    <div className="flex items-start gap-3">
                        <div className="w-9 h-9 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                            <svg className="w-4 h-4 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>
                            </svg>
                        </div>
                        <div>
                            <h3 className="text-sm font-bold text-surface-900">{pendingMention.name} isn't a member</h3>
                            <p className="text-xs text-surface-500 mt-1">
                                <span className="font-semibold text-surface-700">{pendingMention.name}</span> is not in this thread.
                                They won't be notified and won't see this message unless added.
                            </p>
                        </div>
                    </div>
                    <div className="flex flex-col gap-2">
                        <button
                            onClick={async () => {
                                try {
                                    await channelApi.addMember(channel.id, pendingMention!.id);
                                    setChannelMemberIds(prev => new Set([...prev, pendingMention!.id]));
                                    qc.invalidateQueries({ queryKey: ["channels"] });
                                } catch { /* continue even if add fails */ }
                                doInsertMention(pendingMention!);
                                setPendingMention(null);
                            }}
                            className="w-full py-2.5 rounded-xl bg-brand-600 text-white text-sm font-semibold hover:bg-brand-700 transition-colors flex items-center justify-center gap-2"
                        >
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M18 9v3m0 0v3m0-3h3m-3 0h-3m-2-5a4 4 0 11-8 0 4 4 0 018 0zM3 20a6 6 0 0112 0v1H3v-1z"/>
                            </svg>
                            Add {pendingMention.name} and mention
                        </button>
                        <button onClick={() => { doInsertMention(pendingMention!); setPendingMention(null); }}
                            className="w-full py-2 rounded-xl border border-surface-200 text-surface-600 text-sm hover:bg-surface-50 transition-colors">
                            Mention anyway (they won't see it)
                        </button>
                        <button onClick={() => setPendingMention(null)}
                            className="w-full py-2 rounded-xl text-surface-400 text-sm hover:text-surface-600 transition-colors">
                            Cancel
                        </button>
                    </div>
                </div>
            </div>
        )}
        </>
    );
}

function ProductionOrderDrawer({ po, onClose }: { po: any; onClose: () => void }) {
    const [tab, setTab] = useState<"details" | "activity">("details");
    const hasDetails = po.measurements || po.specifications || po.customer_preferences || po.notes;

    return (
        <div className="border border-surface-200 rounded-2xl bg-white shadow-lg overflow-hidden">
            {/* Drawer header */}
            <div className="flex items-center justify-between px-4 py-3 bg-surface-50 border-b border-line">
                <div>
                    <span className="font-mono text-sm font-bold text-surface-900">{po.order_number}</span>
                    <span className="ml-2 text-xs text-surface-500">{po.product_name} · Qty {po.quantity}</span>
                </div>
                <button onClick={onClose} className="w-7 h-7 rounded-full bg-surface-200 flex items-center justify-center text-surface-500 hover:bg-surface-300 transition-colors"
aria-label="Close">
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
                </button>
            </div>

            {/* Tab bar */}
            <div className="flex border-b border-line">
                {(["details", "activity"] as const).map(t => (
                    <button key={t} onClick={() => setTab(t)}
                        className={clsx("flex-1 py-2.5 text-xs font-semibold transition-colors border-b-2 -mb-px",
                            tab === t ? "border-brand-500 text-brand-600" : "border-transparent text-surface-400 hover:text-surface-700")}>
                        {t === "details" ? "📋 Details & Specs" : "💬 Activity & Chat"}
                    </button>
                ))}
            </div>

            {/* Details tab */}
            {tab === "details" && (
                <div className="p-4 space-y-4 max-h-96 overflow-y-auto">
                    {!hasDetails ? (
                        <p className="text-center text-xs text-surface-400 py-8">No specifications or notes recorded for this production order.</p>
                    ) : (
                        <>
                            {po.measurements && Object.keys(po.measurements).length > 0 && (
                                <div>
                                    <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2">Measurements</p>
                                    <div className="bg-accent-50 rounded-xl p-3 grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-1.5">
                                        {Object.entries(po.measurements).map(([k, v]) => (
                                            <div key={k} className="text-xs">
                                                <span className="text-accent-400 capitalize block text-2xs">{k.replace(/_/g, " ")}</span>
                                                <span className="font-bold text-accent-900">{v as string}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}
                            {po.specifications && Object.keys(po.specifications).length > 0 && (
                                <div>
                                    <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2">Specifications</p>
                                    <div className="bg-surface-50 rounded-xl p-3 space-y-1.5">
                                        {Object.entries(po.specifications).map(([k, v]) => (
                                            <div key={k} className="flex gap-3 text-xs">
                                                <span className="text-surface-400 w-32 shrink-0 capitalize">{k.replace(/_/g, " ")}</span>
                                                <span className="font-medium text-surface-900">{v as string}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}
                            {po.customer_preferences && Object.keys(po.customer_preferences).length > 0 && (
                                <div>
                                    <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2">Customer Preferences</p>
                                    <div className="bg-info-50 rounded-xl p-3 space-y-1.5">
                                        {Object.entries(po.customer_preferences).map(([k, v]) => (
                                            <div key={k} className="flex gap-3 text-xs">
                                                <span className="text-info-400 w-32 shrink-0 capitalize">{k.replace(/_/g, " ")}</span>
                                                <span className="font-medium text-info-900">{v as string}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}
                            {po.notes && (
                                <div>
                                    <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2">Notes</p>
                                    <p className="text-xs text-surface-700 bg-surface-50 rounded-xl p-3 whitespace-pre-wrap leading-relaxed">{po.notes}</p>
                                </div>
                            )}
                        </>
                    )}
                    {/* Link to full production order */}
                    <Link to={`/production/orders/${po.id}`} className="flex items-center gap-2 text-xs text-brand-600 hover:text-brand-800 font-medium mt-2">
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"/></svg>
                        Open in Production module
                    </Link>
                </div>
            )}

            {/* Activity tab — real-time channel thread identical to ProductionOrderDetailPage */}
            {tab === "activity" && (
                <div className="p-4">
                    <ProductionOrderChannelThread poId={po.id} />
                </div>
            )}
        </div>
    );
}

// ── Attach Customer Modal ─────────────────────────────────────────────────────

// ── Send an order line to production (MTO) — capture its details ──────────────
function RaiseProductionModal({ order, item, onClose, onDone }: {
    order: Order; item: any; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const [color, setColor] = useState("");
    const [notes, setNotes] = useState("");
    const [dueDate, setDueDate] = useState("");
    const [rows, setRows] = useState<{ k: string; v: string }[]>([{ k: "", v: "" }]);
    const setRow = (i: number, patch: Partial<{ k: string; v: string }>) =>
        setRows(rs => rs.map((r, idx) => idx === i ? { ...r, ...patch } : r));

    // What the line needs from the product's bill of materials, and where each
    // material comes from: the store, or bought (owner, 2026-11-18).
    const { data: needsData, isLoading: needsLoading, isError: needsError } = useQuery({
        queryKey: ["order-item-production-materials", order.id, item.id],
        queryFn: () => ordersApi.productionMaterials(order.id, item.id),
    });
    const needs: MaterialNeed[] = (needsData?.materials ?? []).map(m => ({ ...m, required: Number(m.required), free: Number(m.free) }));
    const [choices, setChoices] = useState<SourceChoices>({});
    useEffect(() => { if (needsData) setChoices(defaultChoices(needsData.materials.map(m => ({ ...m, required: Number(m.required), free: Number(m.free) })))); }, [needsData]);
    const totals = needs.reduce((t, m) => { const s = splitSource(m, choices[m.material_id]); return { store: t.store + (s.store > 0 ? 1 : 0), buy: t.buy + (s.buy > 0 ? 1 : 0) }; }, { store: 0, buy: 0 });
    const blocked = needs.length > 0 && hasProblem(needs, choices);

    const mutation = useMutation({
        mutationFn: () => ordersApi.raiseItemProduction(order.id, item.id, {
            measurements: Object.fromEntries(rows.filter(r => r.k.trim()).map(r => [r.k.trim(), r.v])),
            color: color.trim() || undefined,
            notes: notes.trim() || undefined,
            due_date: dueDate || undefined,
            materials: needs.length > 0 ? toPayload(needs, choices) : undefined,
        }),
        onSuccess: (res: any) => {
            toast.success(`Production order ${res?.production_order_number ?? ""} raised`
                + (res?.materials_status === "waiting" ? " · materials requested from procurement" : ""));
            onDone(); onClose();
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    return (
        <Modal open title="Send to production" onClose={onClose}>
            <div className="p-5 space-y-4">
                <div className="bg-surface-50 rounded-xl px-4 py-3">
                    <p className="text-sm font-semibold text-surface-900">{item.product_name}{item.variant_name ? ` (${item.variant_name})` : ""}</p>
                    <p className="text-xs text-surface-400 mt-0.5">Quantity {item.quantity} · a production order will be raised for this line.</p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                    <div>
                        <label className="text-2xs font-bold text-surface-500 uppercase tracking-wide">Colour</label>
                        <input value={color} onChange={e => setColor(e.target.value)} placeholder="e.g. Purple"
                            className="input mt-1 w-full text-sm" />
                    </div>
                    <div>
                        <label className="text-2xs font-bold text-surface-500 uppercase tracking-wide">Due date</label>
                        <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)}
                            className="input mt-1 w-full text-sm" />
                    </div>
                </div>
                <div>
                    <div className="flex items-center justify-between">
                        <label className="text-2xs font-bold text-surface-500 uppercase tracking-wide">Measurements</label>
                        <button type="button" onClick={() => setRows(rs => [...rs, { k: "", v: "" }])}
                            className="text-2xs font-bold text-brand-600 hover:underline">+ Add measurement</button>
                    </div>
                    <div className="mt-1.5 space-y-1.5">
                        {rows.map((r, i) => (
                            <div key={i} className="flex items-center gap-2">
                                <input value={r.k} onChange={e => setRow(i, { k: e.target.value })} placeholder="Field (e.g. Chest)"
                                    className="input text-sm flex-1 min-w-0" />
                                <input value={r.v} onChange={e => setRow(i, { v: e.target.value })} placeholder="Value (e.g. 40 in)"
                                    className="input text-sm flex-1 min-w-0" />
                                <button type="button" onClick={() => setRows(rs => rs.filter((_, idx) => idx !== i))}
                                    className="w-7 h-7 shrink-0 rounded-lg flex items-center justify-center text-surface-500 hover:text-danger hover:bg-danger-light" aria-label="Remove">
                                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
                                </button>
                            </div>
                        ))}
                    </div>
                    <p className="text-2xs text-surface-400 mt-1">You can add or edit these later on the production order too.</p>
                </div>

                {/* Required materials: from the store, or bought. */}
                <div>
                    <div className="flex items-center justify-between gap-2">
                        <label className="text-2xs font-bold text-surface-500 uppercase tracking-wide">Required materials</label>
                        {needs.length > 0 && <span className="rounded-full bg-surface-100 px-2 py-0.5 text-2xs font-semibold text-surface-600">From bill of materials</span>}
                    </div>
                    {needsLoading ? (
                        <p className="mt-1.5 text-xs text-surface-400">Checking the bill of materials…</p>
                    ) : needsError ? (
                        <p className="mt-1.5 text-xs text-amber-700">Couldn't load the materials. You can still raise the job and choose them on the production order.</p>
                    ) : needs.length === 0 ? (
                        <p className="mt-1.5 text-xs text-surface-500">
                            {needsData?.has_bom ? "The bill of materials is empty." : "This product has no bill of materials yet, so no materials will be reserved or requested."}
                        </p>
                    ) : (
                        <>
                            <p className="mt-0.5 mb-2 text-xs text-surface-500">Choose where each material comes from.</p>
                            <MaterialSourcingFields needs={needs} choices={choices} onChange={setChoices} />
                            {!blocked && (
                                <p className="mt-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                                    <span className="font-semibold">On raising:</span>{" "}
                                    {totals.store > 0 && `${totals.store} material${totals.store === 1 ? "" : "s"} reserved from the store`}
                                    {totals.store > 0 && totals.buy > 0 && " · "}
                                    {totals.buy > 0 && `${totals.buy} requested from procurement`}
                                    {totals.buy > 0 && ". Nothing is ordered until procurement approves it"}.
                                </p>
                            )}
                        </>
                    )}
                </div>

                <div>
                    <label className="text-2xs font-bold text-surface-500 uppercase tracking-wide">Production notes</label>
                    <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
                        placeholder="Style, finishing, customer request…" className="input mt-1 w-full text-sm resize-none" />
                </div>
                <div className="flex gap-2 pt-1">
                    <button onClick={onClose} className="btn-secondary flex-1 text-sm">Cancel</button>
                    <button onClick={() => mutation.mutate()} disabled={mutation.isPending || needsLoading || blocked}
                        className="flex-1 px-4 py-2 rounded-xl bg-brand-600 text-white text-sm font-bold hover:bg-brand-700 disabled:opacity-50 transition-colors">
                        {mutation.isPending ? "Raising…" : "Raise production"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

function AttachCustomerModal({ order, onClose, onDone }: {
    order: Order; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const [mode, setMode]       = useState<"existing" | "new">("existing");
    const [search, setSearch]   = useState("");
    const [selectedCustomer, setSelectedCustomer] = useState<any | null>(null);
    // New customer fields
    const [firstName, setFirstName] = useState(order.customer_name?.split(" ")[0] ?? "");
    const [lastName,  setLastName]  = useState(order.customer_name?.split(" ").slice(1).join(" ") ?? "");
    const [phone,     setPhone]     = useState(order.customer_phone ?? "");
    const [email,     setEmail]     = useState(order.customer_email ?? "");
    // The organisation the order is for. Kept out of the phone field, which is
    // what customer matching keys on across the hub and Neema.
    const [company,   setCompany]   = useState("");

    // Phase 4A: 3 real characters at least, sent once typing settles.
    const searchTerm = useCustomerSearchTerm(search);
    const { data: searchData } = useQuery({
        queryKey: ["customer-search", searchTerm],
        queryFn:  () => searchTerm ? get<{ data: any[] }>(`/v1/admin/customers?search=${encodeURIComponent(searchTerm)}&per_page=8`) : Promise.resolve({ data: [] }),
        enabled:  mode === "existing",
    });
    const customers = (searchData as any)?.data ?? [];

    const mutation = useMutation({
        mutationFn: () => ordersApi.attachCustomer(order.id, mode === "existing"
            ? { customer_id: selectedCustomer?.id }
            : { new_customer: { first_name: firstName, last_name: lastName || undefined, phone, email: email || undefined, company: company.trim() || undefined } }
        ),
        onSuccess: () => { toast.success("Customer attached"); onDone(); onClose(); },
        onError:   (e: ApiError) => toast.error(e.message),
    });

    const canSave = mode === "existing" ? !!selectedCustomer : firstName.trim().length > 0 && phone.trim().length > 0;

    return (
        <Modal open title="Add Customer Details" onClose={onClose}>
            <div className="space-y-4 p-5">
                <div className="flex gap-1 bg-surface-100 rounded-xl p-1">
                    {(["existing", "new"] as const).map(m => (
                        <button key={m} onClick={() => setMode(m)}
                            className={clsx("flex-1 py-1.5 rounded-lg text-xs font-semibold transition-all",
                                mode === m ? "bg-white text-surface-900 shadow-sm" : "text-surface-500 hover:text-surface-700")}>
                            {m === "existing" ? "Existing Customer" : "New Customer"}
                        </button>
                    ))}
                </div>

                {mode === "existing" && (
                    <>
                        <div>
                            <label className="label">Search customer</label>
                            <input type="text" value={search} onChange={e => setSearch(e.target.value)}
                                placeholder="Name, phone, or email…" className="input" autoFocus />
                        </div>
                        {customers.length > 0 && (
                            <div className="border border-surface-200 rounded-xl divide-y divide-line max-h-52 overflow-y-auto">
                                {customers.map((c: any) => (
                                    <button key={c.id} onClick={() => setSelectedCustomer(c)}
                                        className={clsx("w-full text-left px-4 py-2.5 text-xs hover:bg-surface-50 transition-colors",
                                            selectedCustomer?.id === c.id && "bg-brand-50 border-l-2 border-brand-500")}>
                                        <p className="font-semibold">{c.first_name} {c.last_name}</p>
                                        <p className="text-surface-400">{c.phone}{c.email ? ` · ${c.email}` : ""}</p>
                                    </button>
                                ))}
                            </div>
                        )}
                        {selectedCustomer && (
                            <div className="bg-brand-50 rounded-xl px-4 py-3 text-xs">
                                <p className="font-semibold text-brand-800">Selected: {selectedCustomer.first_name} {selectedCustomer.last_name}</p>
                                <p className="text-brand-600">{selectedCustomer.phone}</p>
                            </div>
                        )}
                    </>
                )}

                {mode === "new" && (
                    <>
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <label className="label">First Name <span className="text-danger">*</span></label>
                                <input type="text" value={firstName} onChange={e => setFirstName(e.target.value)} className="input" autoFocus />
                            </div>
                            <div>
                                <label className="label">Last Name</label>
                                <input type="text" value={lastName} onChange={e => setLastName(e.target.value)} className="input" />
                            </div>
                        </div>
                        <div>
                            <label className="label">Phone <span className="text-danger">*</span></label>
                            <input type="tel" value={phone} onChange={e => setPhone(e.target.value)} className="input" placeholder="+254…" />
                        </div>
                        <div>
                            <label className="label">Email <span className="text-surface-400">(optional)</span></label>
                            <input type="email" value={email} onChange={e => setEmail(e.target.value)} className="input" />
                        </div>
                        <div>
                            <label className="label">Company or church <span className="text-surface-400">(optional)</span></label>
                            <input type="text" value={company} onChange={e => setCompany(e.target.value)} className="input"
                                placeholder="e.g. Cooperative Bank of Kenya" />
                        </div>
                    </>
                )}

                <div className="flex gap-3">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button onClick={() => mutation.mutate()} disabled={mutation.isPending || !canSave}
                        className="btn-primary flex-1 disabled:opacity-40">
                        {mutation.isPending ? "Saving…" : "Attach Customer"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

// ── Order Audit Log ───────────────────────────────────────────────────────────

function OrderAuditLog({ orderId, onClose }: { orderId: number; onClose: () => void }) {
    const { data, isLoading, refetch } = useQuery({
        queryKey: ["order-audit", orderId],
        queryFn:  () => ordersApi.auditLog(orderId),
        staleTime: 0,          // always fresh - audit logs change on every action
        refetchOnWindowFocus: true,
    });

    const logs = (data as any)?.data ?? [];

    // Icon by event category
    const actionIcon = (event: string) => {
        const s = { fill: "none" as const, viewBox: "0 0 24 24", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, className: "w-3.5 h-3.5" };
        if (event.includes("payment") || event.includes("mpesa") || event.includes("paystack") || event.includes("flutterwave"))
            return <svg {...s}><path d="M2.25 8.25h19.5M2.25 9h19.5m-16.5 5.25h6m-6 2.25h3m-3.75 3h15a2.25 2.25 0 002.25-2.25V6.75A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25v10.5A2.25 2.25 0 004.5 19.5z"/></svg>;
        if (event.includes("currency"))
            return <svg {...s}><path d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253M3 12a8.96 8.96 0 01.284-2.253"/></svg>;
        if (event.includes("status") || event.includes("cancel"))
            return <svg {...s}><path d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99"/></svg>;
        if (event.includes("customer"))
            return <svg {...s}><path d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"/></svg>;
        if (event.includes("refund"))
            return <svg {...s}><path d="M6 18L18 6M6 6l12 12"/></svg>;
        if (event.includes("ship"))
            return <svg {...s}><path d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12"/></svg>;
        if (event.includes("note"))
            return <svg {...s}><path d="M7.5 8.25h9m-9 3H12m-9.75 1.51c0 1.6 1.123 2.994 2.707 3.227 1.129.166 2.27.293 3.423.379.35.026.67.21.865.501L12 21l2.755-4.133a1.14 1.14 0 01.865-.501 48.172 48.172 0 003.423-.379c1.584-.233 2.707-1.626 2.707-3.228V6.741c0-1.602-1.123-2.995-2.707-3.228A48.394 48.394 0 0012 3c-2.392 0-4.744.175-7.043.513C3.373 3.746 2.25 5.14 2.25 6.741v6.018z"/></svg>;
        if (event.includes("production"))
            return <svg {...s}><path d="M11.42 15.17L17.25 21A2.652 2.652 0 0021 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 11-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 004.486-6.336l-3.276 3.277a3.004 3.004 0 01-2.25-2.25l3.276-3.276a4.5 4.5 0 00-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437l1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008z"/></svg>;
        return <svg {...s}><path d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>;
    };

    const actionColor = (event: string) => {
        if (event === "created")                          return "bg-success-light text-success";
        if (event.includes("approved"))                  return "bg-success-200 text-success-900";
        if (event.includes("payment") || event.includes("mpesa") || event.includes("paystack") || event.includes("flutterwave"))
                                                          return "bg-brand-50 text-brand-600";
        if (event.includes("currency"))                  return "bg-info-50 text-info-700";
        if (event.includes("status"))                    return "bg-info-200 text-info-900";
        if (event.includes("ship"))                      return "bg-accent-50 text-accent-600";
        if (event.includes("production"))                return "bg-brand-100 text-brand-800";
        if (event.includes("cancel") || event.includes("refund") || event.includes("rejected"))
                                                          return "bg-danger-light text-danger";
        if (event.includes("note"))                      return "bg-amber-50 text-amber-600";
        return "bg-surface-100 text-surface-500";
    };

    return (
        <div className="fixed inset-0 z-40 flex justify-end">
            <div className="flex-1 bg-black/20" onClick={onClose} />
            <div className="w-full max-w-md bg-white shadow-2xl flex flex-col animate-slide-left">
                <div className="flex items-center justify-between px-5 py-4 border-b border-line shrink-0">
                    <div>
                        <h2 className="font-bold text-surface-900">Audit Trail</h2>
                        <p className="text-2xs text-surface-400 mt-0.5">All activity on this order</p>
                    </div>
                    <div className="flex items-center gap-2">
                        <button onClick={() => refetch()} className="btn-ghost btn-icon btn-sm"
aria-label="Refresh" title="Refresh">
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99"/></svg>
                        </button>
                        <button onClick={onClose} className="btn-ghost btn-icon btn-sm"
aria-label="Close">
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
                        </button>
                    </div>
                </div>
                <div className="flex-1 overflow-y-auto p-4">
                    {isLoading ? (
                        <div className="flex justify-center py-12"><Spinner /></div>
                    ) : logs.length === 0 ? (
                        <div className="text-center py-12 space-y-2">
                            <svg className="w-8 h-8 text-surface-500 mx-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z"/></svg>
                            <p className="text-surface-400 text-xs">No activity recorded yet.</p>
                            <p className="text-surface-500 text-2xs">Actions on this order will appear here.</p>
                        </div>
                    ) : (
                        <div className="relative">
                            <div className="absolute left-[18px] top-4 bottom-4 w-px bg-surface-100" />
                            <div className="space-y-5">
                                {logs.map((log: any) => {
                                    // Backend returns event + label (human-readable) + summary (rich detail)
                                    const event   = log.event ?? log.action ?? "";
                                    const label   = log.label  ?? event.replace(/_/g, " ");
                                    // Prefer the backend-computed summary; fall back to description
                                    const summary = log.summary ?? log.description ?? null;
                                    // Actor: backend returns nested {id, name, email} or flat actor_name
                                    const actorName = log.actor?.name ?? log.actor_name ?? "System";
                                    return (
                                    <div key={log.id} className="flex items-start gap-3">
                                        <div className={clsx("w-9 h-9 rounded-full flex items-center justify-center shrink-0 relative z-10", actionColor(event))}>
                                            {actionIcon(event)}
                                        </div>
                                        <div className="flex-1 min-w-0 pt-1">
                                            <div className="flex items-baseline justify-between gap-2">
                                                <p className="text-xs font-semibold text-surface-900 capitalize">{label}</p>
                                                <time className="text-2xs text-surface-400 shrink-0">
                                                    {new Date(log.created_at).toLocaleString("en-KE", { dateStyle: "short", timeStyle: "short" })}
                                                </time>
                                            </div>
                                            {summary && summary !== label && (
                                                <p className="text-2xs text-surface-600 mt-0.5 leading-relaxed">{summary}</p>
                                            )}
                                            <p className="text-2xs text-surface-400 mt-1 flex items-center gap-1">
                                                <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"/></svg>
                                                <span className="font-medium text-surface-500">{actorName}</span>
                                                {log.ip_address && <span className="text-surface-500 ml-1">· {log.ip_address}</span>}
                                            </p>
                                        </div>
                                    </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

/**
 * Undo a payment that was recorded or approved by mistake. Nothing is deleted:
 * the payment is voided with the reason, goods a full payment took off the
 * shelf go back, its receipt is marked void, and the status the payment
 * advanced automatically is returned when the box is ticked. The owner's
 * reversal takes effect at once; everyone else's becomes a request finance
 * signs. Provider-verified money (M-Pesa, card) and till cash are refused by
 * the server with the right door named.
 */
function ReversePaymentModal({ order, payment, immediate, onClose, onDone }: {
    order: Order; payment: any; immediate: boolean; onClose: () => void; onDone: () => void;
}) {
    const toast = useToastStore();
    const [reason, setReason]   = useState("");
    const [restore, setRestore] = useState(true);
    const cc = order.currency_code || "KES";
    const fmtMoney = (n: number) => `${cc} ${formatAmount(n)}`;
    const autoAdvanced = ["processing", "confirmed"].includes(order.status);

    const mutation = useMutation({
        mutationFn: () => ordersApi.reversePayment(order.id, payment.id, { reason: reason.trim(), restore_status: restore }),
        onSuccess: (res) => { toast.success(res?.message ?? (immediate ? "Payment reversed" : "Reversal requested")); onDone(); },
        onError:   (e: ApiError) => toast.error(e.message),
    });

    return (
        <Modal open title={immediate ? "Reverse this payment" : "Request a payment reversal"} onClose={onClose}>
            <div className="space-y-4 p-5">
                <div className="rounded-xl border border-line bg-surface-50 p-3 text-xs space-y-1">
                    <div className="flex justify-between"><span className="text-surface-500">Payment</span><span className="font-mono">{payment.payment_number ?? "—"}</span></div>
                    <div className="flex justify-between"><span className="text-surface-500">Amount</span><span className="font-semibold">{payment.currency_code && payment.currency_code !== cc ? `${payment.currency_code} ${formatAmount(payment.amount)}` : fmtMoney(payment.amount)}</span></div>
                    <div className="flex justify-between"><span className="text-surface-500">Method</span><span className="uppercase">{String(payment.payment_method ?? "").replace(/_/g, " ")}</span></div>
                </div>
                <p className="text-xs text-surface-600">
                    {immediate
                        ? "The order will read unpaid at once. The payment stays on record as voided, with your reason and name, so the audit trail shows what happened and who undid it."
                        : "The order keeps reading paid until finance approves this request. On approval the payment is voided with your reason and the order reads unpaid."}
                    {" "}Goods a full payment took off the shelf go back on it and the receipt for this payment is marked void.
                </p>
                <div>
                    <label className="block text-xs font-semibold text-surface-700 mb-1">Why was this payment a mistake? <span className="text-danger">*</span></label>
                    <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} autoFocus
                        placeholder="e.g. Approved the wrong proof; the customer has not paid."
                        className="w-full rounded-xl border border-line bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400" />
                </div>
                {autoAdvanced && (
                    <label className="flex items-start gap-2 text-xs text-surface-700 cursor-pointer">
                        <input type="checkbox" checked={restore} onChange={(e) => setRestore(e.target.checked)} className="mt-0.5" />
                        <span>Also return the order to the status it had before this payment (it is <strong>{order.status}</strong> now). Only an automatic advance is undone; a status a person set by hand is left as it is.</span>
                    </label>
                )}
                <div className="flex justify-end gap-2 pt-1">
                    <button onClick={onClose} className="px-4 py-2 text-sm rounded-xl border border-line text-surface-600 hover:bg-surface-50">Cancel</button>
                    <button onClick={() => mutation.mutate()} disabled={reason.trim().length < 3 || mutation.isPending}
                        className="px-4 py-2 text-sm rounded-xl bg-danger text-white font-semibold disabled:opacity-50">
                        {mutation.isPending ? "Working…" : immediate ? "Reverse payment" : "Send request"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}


/**
 * What a payment counts for on its order, in the ORDER's currency (owner,
 * 2026-11-05; server rule App\Support\PaymentCredit). A payment keeps the
 * currency it was paid in; after the order switches currency it counts its
 * share (order_amount). Otherwise it counts as its own amount.
 */
const countedGross = (p: any): number => p.order_currency_code ? Number(p.order_amount ?? 0) : Number(p.amount ?? 0);
const countedNet = (p: any): number => {
    const amount = Number(p.amount ?? 0), refunded = Number(p.refund_amount ?? 0);
    if (!p.order_currency_code || amount === 0) return amount - refunded;
    return (amount - refunded) * Number(p.order_amount ?? 0) / amount;
};


/**
 * "Bill in" (owner, 2026-11-05): a customer abroad pays in US dollars or their
 * own country's currency. Pick one, then Apply; the lines are re-priced from
 * the price list. Before payment: anyone who edits orders. After payment:
 * the super admin only (with step-up and a reason) — each payment keeps the
 * currency it was paid in and counts its share in the new one.
 */
function BillCurrencyControl({ order }: { order: Order }) {
    const qc = useQueryClient();
    const toast = useToastStore();
    const { can, isSuperAdmin } = usePermissions();
    const country = (order as any).customer_country_code as string | null;
    const { data: countryData } = useQuery({
        queryKey: ["countries-all"],
        queryFn:  () => get<{ data: Array<{ code: string; sale_currency?: string | null; is_active: boolean }> }>("/v1/admin/countries"),
        staleTime: 300_000,
        enabled: !!(order as any).is_international && !!country,
    });
    const own = countryData?.data?.find(c => c.code === country)?.sale_currency ?? null;
    const choices = Array.from(new Set([own, "USD"].filter((c): c is string => !!c)));
    const current = order.currency_code ?? "";
    const [pick, setPick] = useState(current);
    const [reason, setReason] = useState("");
    useEffect(() => setPick(current), [current]);

    const paidStarted = order.payment_status !== "pending" || (order.payments ?? []).some((p: any) =>
        ["paid", "processing", "confirmed"].includes(p.status) || (p.requires_approval && p.approval_status === "pending_review"));
    const dead = ["cancelled", "voided", "refunded"].includes(order.status);
    const mayApply = !dead && can("orders.edit") && (!paidStarted || isSuperAdmin);

    const apply = useMutation({
        mutationFn: () => post<{ message: string }>(`/v1/admin/orders/${order.id}/bill-currency`, {
            currency_code: pick, ...(paidStarted ? { reason: reason.trim() } : {}),
        }),
        onSuccess: (r) => {
            toast.success(r.message);
            setReason("");
            void qc.invalidateQueries({ queryKey: ["order"] });   // the page keys it by the URL's id
            void qc.invalidateQueries({ queryKey: ["orders"] });
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    if (!(order as any).is_international || !country || choices.length < 2 || !mayApply) return null;
    const changed = pick !== current;

    return (
        <div className="rounded-lg border border-info-200 bg-info-50/60 p-2.5 space-y-2">
            <label className="flex items-center justify-between gap-2">
                <span className="text-surface-500 shrink-0">Bill in</span>
                <select value={pick} onChange={e => setPick(e.target.value)} aria-label="Bill this order in"
                    className="input input-sm max-w-[120px] py-1 text-xs font-mono font-bold">
                    {choices.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
            </label>
            {changed && paidStarted && (
                <>
                    <p className="text-2xs text-surface-600">Payment has started. Each payment keeps the currency it was paid in and counts its share of the order in {pick}.</p>
                    <input className="input input-sm text-xs" placeholder="Reason (kept in the audit trail)" maxLength={300}
                        value={reason} onChange={e => setReason(e.target.value)} />
                </>
            )}
            {changed && (
                <button type="button" onClick={() => apply.mutate()}
                    disabled={apply.isPending || (paidStarted && reason.trim().length < 3)}
                    className="btn-primary btn-sm w-full justify-center">
                    {apply.isPending ? <Spinner size="xs" className="border-white/30 border-t-white" /> : null}
                    Apply — bill in {pick}
                </button>
            )}
        </div>
    );
}


/**
 * The owner deletes a payment that should never have been there (owner,
 * 2026-11-05). Softly: it is voided — counts for nothing anywhere — and
 * hidden on this page; the record, who and why stay ("Show deleted").
 */
function DeletePaymentModal({ order, payment, onClose, onDone }: { order: Order; payment: any; onClose: () => void; onDone: () => void }) {
    const toast = useToastStore();
    const [reason, setReason] = useState("");
    const del = useMutation({
        mutationFn: () => post<{ message: string }>(`/v1/admin/orders/${order.id}/payments/${payment.id}/remove`, { reason: reason.trim() }),
        onSuccess: (r) => { toast.success(r.message); onDone(); },
        onError: (e: ApiError) => toast.error(e.message),
    });
    const ccy = payment.currency_code ?? order.currency_code;

    return (
        <Modal open onClose={onClose} title="Delete this payment (owner)" size="sm"
            footer={<>
                <button onClick={onClose} className="btn-ghost btn-sm" disabled={del.isPending}>Cancel</button>
                <button onClick={() => del.mutate()} disabled={del.isPending || reason.trim().length < 5} className="btn-danger btn-sm">
                    {del.isPending ? <Spinner size="xs" className="border-white/30 border-t-white" /> : null} Delete payment
                </button>
            </>}>
            <div className="space-y-3 text-sm">
                <div className="rounded-xl border border-line bg-surface-50 p-3 text-xs space-y-1">
                    <div className="flex justify-between"><span className="text-surface-500">Payment</span><span className="font-mono">{payment.payment_number ?? "—"}</span></div>
                    <div className="flex justify-between"><span className="text-surface-500">Amount</span><span className="font-semibold">{ccy} {formatAmount(payment.amount)}</span></div>
                    <div className="flex justify-between"><span className="text-surface-500">Method</span><span className="uppercase">{String(payment.payment_method ?? "").replace(/_/g, " ")}</span></div>
                </div>
                <p className="text-xs text-surface-600">
                    It stops counting everywhere — the balance, reports and cash — and the order&apos;s balance is worked out again.
                    The record stays behind &ldquo;Show deleted&rdquo; with your reason, for the audit trail. You will be asked to confirm it is you.
                </p>
                <label className="block space-y-1"><span className="text-xs font-medium text-surface-700">Why is it deleted? *</span>
                    <input value={reason} onChange={(e) => setReason(e.target.value)} className="input w-full" maxLength={500}
                        placeholder="e.g. Customer never sent it; recorded in error" /></label>
            </div>
        </Modal>
    );
}

export default function OrderDetailPage() {
    const { download: downloadPdf, fetchFile: fetchPdfFile, loading: pdfLoading } = usePdfDownload();
    // A prepared PDF waiting for a fresh tap to open the phone's share sheet.
    const [readyPdf, setReadyPdf] = useState<File | null>(null);
    const { id }   = useParams<{ id: string }>();
    const navigate = useNavigate();
    const toast    = useToastStore();
    const qc       = useQueryClient();

    const [showStatusModal,   setShowStatusModal]   = useState(false);
    const [statusTarget,      setStatusTarget]      = useState<OrderStatus | undefined>();
    const [showRefundModal,   setShowRefundModal]    = useState(false);
    const [showVoidModal,     setShowVoidModal]      = useState(false);
    const [showPaymentModal,  setShowPaymentModal]   = useState(false);
    const [showReceiptModal,  setShowReceiptModal]   = useState(false);
    const [showShippingModal, setShowShippingModal]  = useState(false);
    const [showDepositModal,  setShowDepositModal]   = useState(false);
    const [showCustomerModal, setShowCustomerModal]  = useState(false);
    const [showAuditLog,      setShowAuditLog]       = useState(false);
    const [showAllOrderHistory, setShowAllOrderHistory] = useState(false);
    const [showCurrencyModal, setShowCurrencyModal]  = useState(false);
    const [noteText,          setNoteText]           = useState("");
    const [noteInternal,      setNoteInternal]       = useState(true);

    // Phase 4 - payment link + M-Pesa verify
    const [paymentLink,       setPaymentLink]        = useState<string | null>(null);
    const [paymentLinkLoading, setPaymentLinkLoading] = useState(false);
    const [currencyCheck,     setCurrencyCheck]      = useState<{ message: string; suggested: string; country: string } | null>(null);
    const [keepReason,        setKeepReason]         = useState("");
    const [verifyingPaymentId,         setVerifyingPaymentId]         = useState<number | null>(null);
    const [mpesaCode,                  setMpesaCode]                  = useState("");
    const [verifyingPaystackPaymentId, setVerifyingPaystackPaymentId] = useState<number | null>(null);
    const [paystackVerifyRef,          setPaystackVerifyRef]          = useState("");

    const { data, isLoading } = useQuery({
        queryKey: ["order", id],
        queryFn:  () => ordersApi.get(Number(id)),
        enabled:  !!id,
        // While Safaricom is answering an M-Pesa receipt check, refresh so the
        // payment turns Paid (or shows why not) without a reload.
        refetchInterval: (query) => {
            const o: any = (query.state.data as any)?.order ?? query.state.data;
            return (o?.payments ?? []).some(isAwaitingSafaricom) ? 5000 : false;
        },
    });
    // ordersApi.get returns { order: Order } - unwrap
    const order: Order | undefined = (data as any)?.order ?? data as any;

    const refresh = () => qc.invalidateQueries({ queryKey: ["order", id] });

    const { can: canDo, canAny: canDoAny, isSuperAdmin } = usePermissions();
    // The owner corrects a recorded payment's details (2026-10-16).
    const [correctingPayment, setCorrectingPayment] = useState<OrderPayment | null>(null);
    const [viewingPaymentId, setViewingPaymentId] = useState<string | number | null>(null);
    const [reversingPayment,  setReversingPayment]  = useState<OrderPayment | null>(null);
    const [deletingPayment,   setDeletingPayment]   = useState<OrderPayment | null>(null);
    const [showDeleted,       setShowDeleted]       = useState(false);
    // Currencies a payment may be corrected to: the order's, USD, the customer's own.
    const { data: countriesForPay } = useQuery({
        queryKey: ["countries-all"],
        queryFn:  () => get<{ data: Array<{ code: string; sale_currency?: string | null }> }>("/v1/admin/countries"),
        staleTime: 300_000,
        enabled: isSuperAdmin,
    });
    // A settled payment recorded by mistake: the owner reverses it at once, finance-grade staff ask.
    const canReverse = isSuperAdmin || canDo("payments.void") || canDo("payments.request_void");

    // Send-to-production (MTO) per line: available once payment is received, for
    // staff who can raise production. The quote→invoice→receipt flow has no POS
    // MTO toggle, so this is where a paid line gets sent to the workshop.
    const [productionItem, setProductionItem] = useState<any | null>(null);
    const paymentReceived = ["paid", "partial", "deposit"].includes(order?.payment_status ?? "");
    // Order-level eligibility only. The PER-LINE rule is item.is_producible:
    // the owner's instruction is that a product not marked producible at the hub
    // must not offer "MTO · Send to production" at all — it was showing on
    // bought-in stock like wafer bread, where a workshop task means nothing.
    const canRaiseProduction = paymentReceived && canDo("production.raise_order")
        && !["cancelled", "refunded", "voided"].includes(order?.status ?? "");

    // ── Dispatch authorization (hand-over control) ────────────────────────────
    const dispatchMutation = useMutation({
        mutationFn: () => ordersApi.authorizeDispatch(order!.id),
        onSuccess:  (res: any) => { toast.success(res?.message ?? "Dispatch authorized"); refresh(); },
        onError:    (e: ApiError) => toast.error(e.message),
    });

    // ── Price adjustment ──────────────────────────────────────────────────────
    const [adjustingItemId, setAdjustingItemId] = useState<number | null>(null);
    const [priceInput, setPriceInput] = useState<string>("");
    const adjustPriceMutation = useMutation({
        mutationFn: ({ itemId, price }: { itemId: number; price: number }) =>
            ordersApi.adjustItemPrice(order!.id, itemId, price),
        onSuccess: () => { refresh(); setAdjustingItemId(null); toast.success("Price updated"); },
        onError:   (e: any) => toast.error(e?.message ?? "Failed to update price"),
    });

    // ── Line-item editing ─────────────────────────────────────────────────────
    // Staged, never optimistic. Edits accumulate in `itemsDraft`; nothing is
    // sent until Update, and the figures on screen after that come from the
    // server's response, not from arithmetic done here. Money is the server's
    // to compute — see OrderLineEditor.
    const canEditItems = canDo("orders.edit_items")
        && !["cancelled", "refunded", "voided"].includes(order?.status ?? "");
    const [itemsDraft, setItemsDraft]     = useState<DraftLine[] | null>(null);
    // This person's discount limit on a line (their role's); null for the super_admin.
    // The server enforces it (and measures a lowered unit price as well).
    const discountCap = useDiscountCap();
    // What one staged line may still take off: the limit of the line, and no more
    // than the ORDER has left — the limit of its gross, less the order discount and
    // the other lines' discounts. (Infinity for the super_admin.)
    const lineDiscountRoom = (l: DraftLine): number => {
        if (discountCap === null) return Infinity;
        const lines = itemsDraft ?? [];
        const gross = lines.reduce((s, x) => s + x.unit_price * x.quantity, 0);
        const others = lines.filter((x) => x.key !== l.key).reduce((s, x) => s + x.discount_amount, 0);
        const orderRoom = maxDiscountAmount(gross, discountCap) - Number(order?.discount_amount ?? 0) - others;
        return Math.max(0, Math.min(maxDiscountAmount(l.unit_price * l.quantity, discountCap), orderRoom));
    };
    const [editingLineKey, setEditingLineKey] = useState<string | null>(null);
    const [showAddItem, setShowAddItem]   = useState(false);
    const [itemsReason, setItemsReason]   = useState("");
    // The order-level discount being edited (owner, 2026-11-06); null = as booked.
    const [itemsOrderDiscount, setItemsOrderDiscount] = useState<string | null>(null);
    const orderDiscountChanged = itemsOrderDiscount !== null
        && itemsOrderDiscount.trim() !== ""
        && Number(itemsOrderDiscount) !== Number(order?.discount_amount ?? 0);
    // Set when the server asks for an explicit acknowledgement (paid / shipped).
    const [itemsConfirm, setItemsConfirm] = useState<{ reason: string; message: string } | null>(null);
    // An order can be BOTH paid and shipped, so the server refuses twice.
    // Acknowledgements accumulate — confirming the second must not drop the first.
    const [itemsConfirmed, setItemsConfirmed] = useState({ paid: false, shipped: false });
    const [itemsResult, setItemsResult]   = useState<
        Awaited<ReturnType<typeof ordersApi.updateItems>> | null
    >(null);

    const beginDraft = (): DraftLine[] =>
        itemsDraft ?? (order?.items ?? []).map(toDraftLine);

    const updateItemsMutation = useMutation({
        mutationFn: (confirm?: { paid?: boolean; shipped?: boolean }) =>
            ordersApi.updateItems(order!.id, {
                items: (itemsDraft ?? []).map((l) => ({
                    ...(l.id ? { id: l.id } : {
                        product_id:         l.product_id,
                        product_variant_id: l.product_variant_id ?? null,
                    }),
                    quantity:        l.quantity,
                    ...orderItemUnitPricePayload(l),
                    discount_amount: l.discount_amount,
                })),
                ...(itemsReason.trim() ? { reason: itemsReason.trim() } : {}),
                ...(orderDiscountChanged ? { order_discount: Math.max(0, Number(itemsOrderDiscount)) } : {}),
                ...(confirm?.paid    ? { confirm_paid_change: true }    : {}),
                ...(confirm?.shipped ? { confirm_shipped_change: true } : {}),
            }),
        onSuccess: (res) => {
            setItemsDraft(null);
            setEditingLineKey(null);
            setItemsReason("");
            setItemsOrderDiscount(null);
            setItemsConfirm(null);
            setItemsConfirmed({ paid: false, shipped: false });
            setItemsResult(res);
            toast.success(res.message);
            refresh();
        },
        onError: (e: ApiError) => {
            // Two of the refusals are "are you sure?", not "no". Surface the
            // confirmation instead of a red toast the operator can't act on.
            // A paid order's edit is a correction and must say why
            // (reason_required) — same dialog, asking for the reason.
            if (e.reason === "confirm_paid_change" || e.reason === "confirm_shipped_change" || e.reason === "reason_required") {
                setItemsConfirm({ reason: e.reason, message: e.message });
                return;
            }
            toast.error(e.message);
        },
    });

    const noteMutation = useMutation({
        mutationFn: () => ordersApi.addNote(order!.id, { note: noteText, is_internal: noteInternal }),
        onSuccess:  () => { toast.success("Note added"); setNoteText(""); refresh(); },
        onError:    (e: ApiError) => toast.error(e.message),
    });

    const resendMutation = useMutation({
        mutationFn: () => ordersApi.resendConfirmation(order!.id),
        onSuccess:  () => toast.success("Confirmation email sent"),
        onError:    (e: ApiError) => toast.error(e.message),
    });

    // Phase 4 - fetch/generate payment link. A foreign customer's order still
    // in KES stops here (409 foreign_customer_in_home_currency): switch it to
    // their currency, or keep KES on purpose with a reason (owner, 2026-10-29).
    const handleGetPaymentLink = async (keep?: string) => {
        if (!order) return;
        setPaymentLinkLoading(true);
        try {
            const res = await ordersApi.getPaymentLink(order.id, keep);
            const url = res.payment_url ?? res.url;
            setPaymentLink(url);
            setCurrencyCheck(null);
            await navigator.clipboard.writeText(url).catch(() => {});
            toast.success("Payment link copied to clipboard!");
        } catch (e: any) {
            if (e?.reason === "foreign_customer_in_home_currency") {
                setCurrencyCheck({
                    message:   e.message,
                    suggested: String(e.detail?.suggested_currency ?? "USD"),
                    country:   String(e.detail?.country_code ?? (order as any).customer_country_code ?? ""),
                });
            } else {
                toast.error(e.message ?? "Could not generate payment link");
            }
        } finally {
            setPaymentLinkLoading(false);
        }
    };
    const switchAndGetLink = async () => {
        if (!order || !currencyCheck) return;
        setPaymentLinkLoading(true);
        try {
            const r: any = await ordersApi.updateCurrency(order.id, currencyCheck.country);
            toast.success(`Order moved to ${r.currency_code}${r.new_total != null ? ` · ${r.currency_code} ${formatAmount(r.new_total)}` : ""}`);
            refresh();
        } catch (e: any) {
            toast.error(e.message ?? "Could not switch the currency");
            setPaymentLinkLoading(false);
            return;
        }
        await handleGetPaymentLink();
    };

    // Phase 4 - M-Pesa offline verification mutation
    const verifyMpesaMutation = useMutation({
        mutationFn: ({ paymentId, code }: { paymentId: number; code: string }) =>
            ordersApi.verifyMpesa(order!.id, paymentId, code || undefined),
        onSuccess: (res) => {
            // 202 pending: Safaricom was asked — not paid yet.
            if (res.pending) toast.info(res.message);
            else toast.success(res.message);
            setVerifyingPaymentId(null);
            setMpesaCode("");
            refresh();
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    const verifyPaystackMutation = useMutation({
        mutationFn: ({ paymentId, reference }: { paymentId: number; reference: string }) =>
            ordersApi.verifyPaystack(order!.id, paymentId, reference),
        onSuccess: (res) => {
            toast.success(res.message ?? "Paystack payment confirmed ✓");
            setVerifyingPaystackPaymentId(null);
            setPaystackVerifyRef("");
            refresh();
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    if (isLoading) return <div className="flex items-center justify-center h-64"><Spinner size="lg" /></div>;
    if (!order) {
        // Arrived from Neema's "Open in hub" with the order's own token, but
        // this hub account cannot read orders (403 from the API). Show them
        // what the CUSTOMER sees rather than a dead end — the token is the
        // authorisation, and they were handed it by an authenticated Neema
        // session. See HandoffPage for the security model.
        let handoff: string | null = null;
        try { handoff = sessionStorage.getItem(`ho:${id}`); } catch { /* private mode */ }
        if (handoff) {
            try { sessionStorage.removeItem(`ho:${id}`); } catch { /* ignore */ }
            return <Navigate to={`/order/${handoff}`} replace />;
        }
        return (
            <div className="text-center text-surface-400 py-20">
                Order not found, or you don’t have permission to view it.
            </div>
        );
    }

    // Contact links. Keyed on the ORDER NUMBER so they resolve for a Meta
    // customer whose thread is keyed by a page-scoped id rather than a phone.
    const chatUrl   = neemaChatUrl(order.customer_phone, order.order_number);
    const chatLabel = chatChannelLabel(order.source_channel);
    const callsUrl  = neemaCallsUrl(order.customer_phone);

    const nextStatuses   = STATUS_FLOW[order.status]?.next ?? [];
    // Each action below also needs the permission its API route demands
    // (routes/api.php, orders group): a button the server would refuse is not shown.
    const canEditOrder      = canDo("orders.edit");
    const canSetDeposit     = canDo("orders.set_deposit");
    const canSetShippingFee = canDo("orders.set_shipping_fee");
    const canUpdateStatus = nextStatuses.length > 0 && canEditOrder;
    const progressStatuses: OrderStatus[] = [
        ...nextStatuses.filter((status) => ["processing", "confirmed", "shipped"].includes(status)),
        "delivered", "completed",
    ];
    const openStatusModal = (target: OrderStatus) => {
        setStatusTarget(target);
        setShowStatusModal(true);
    };
    const canRefund = ["completed"].includes(order.status) && canDo("orders.refund");
    // Void is admin-only: allowed before shipping/delivery, not after payment
    const canVoid = ["pending", "processing", "confirmed"].includes(order.status) && canDo("orders.cancel");
    const cc = order.currency_code ?? "KES";

    // Capture-once, then locked: a walk-in / guest order can have its
    // customer details filled in at any time (even after it's completed —
    // e.g. a receipt printed before the cashier keyed the name in), but once
    // captured they're frozen. Mirrors the server-authoritative rule in
    // OrderController::attachCustomer.
    const customerCaptured = !!(order.customer_name?.trim() || order.user_id || order.customer_phone?.trim());
    const canAttachCustomer = !customerCaptured && canDoAny("orders.edit", "orders.create");

    // Country/currency can only be changed while no payment has been started
    const canChangeCurrency = order.payment_status === "pending" &&
        !["cancelled", "voided", "refunded"].includes(order.status) && canEditOrder;

    // Payment summary
    const totalPaid = order.payments
        ?.filter((p: any) => p.status === "paid")
        .reduce((s: number, p: any) => s + countedNet(p), 0) ?? 0;
    const outstanding = Math.max(0, order.total_amount - totalPaid);
    const canAddPayment = outstanding > 0 && !["cancelled", "voided", "refunded"].includes(order.status) && canDo("payments.record");

    // Owner, 2026-10-26: a dead order takes no payment — no link, nothing
    // recorded. The API refuses as well (Order::isPayable); this says why
    // instead of leaving the buttons silently missing.
    const isDeadOrder = ["cancelled", "voided", "refunded"].includes(order.status);
    const paymentsClosedReason = isDeadOrder
        ? `Payments are closed — this order is ${order.status}. A payment can't be taken or recorded against it.`
        : null;
    // Money that settled after the cancel (a push approved before it), not yet refunded back.
    const isLateUnrefunded = (p: any) =>
        !!p.received_after_cancel_at && Number(p.refund_amount ?? 0) + 0.005 < Number(p.amount);
    const lateUnrefunded = ((order as any).payments ?? []).filter(isLateUnrefunded);

    // Payments awaiting admin approval - blocks order progression
    const pendingApprovalPayments = ((order as any).payments ?? []).filter(
        (p: any) => p.requires_approval && p.approval_status === "pending_review"
    );
    const hasPendingApproval = pendingApprovalPayments.length > 0;

    // Dispatch (hand-over) control — a paid POS sale must be released for
    // hand-over by an authorized person before goods leave.
    const isPosOrder     = order.order_type === "pos";
    const isDispatched   = !!order.dispatched_at;
    const awaitingDispatch = isPosOrder && order.payment_status === "paid" && !isDispatched
        && !["cancelled", "voided", "refunded"].includes(order.status);
    const canAuthorizeDispatch = canDo("orders.authorize_dispatch");

    // ── Receipt actions: reach the customer, copy, share ──────────────────────
    // Turn a local Kenyan number into a wa.me number (07… → 2547…).
    const waNumber = (p?: string | null): string | null => {
        if (!p) return null;
        let d = p.replace(/[^\d]/g, "");
        if (d.startsWith("0")) d = "254" + d.slice(1);
        else if (d.length === 9) d = "254" + d;
        return d.length >= 11 ? d : null;
    };
    const receiptSummary = () => [
        `Bethany House · ${order.order_number}`,
        order.customer_name ? `For: ${order.customer_name}` : null,
        `Total: ${fmt(order.total_amount, cc)}`,
        outstanding > 0 ? `Balance due: ${fmt(outstanding, cc)}` : "Paid in full ✓",
        "Thank you for shopping with us!",
    ].filter(Boolean).join("\n");
    // The customer's document (owner, 2026-10-15): once any money is in, the
    // receipt PDF (items, every settled payment, balance or PAID IN FULL);
    // before that, the invoice PDF showing what is due.
    const hasPayment  = totalPaid > 0.005;
    const docSubtype  = hasPayment ? "receipt" : "invoice";
    const docLabel    = hasPayment ? "Receipt" : "Invoice";
    const downloadCustomerDoc = () => downloadPdf("orders", order.id, docSubtype);

    /** Opens the phone's share sheet with the PDF attached. True when handled (sent or cancelled). */
    const sharePdfFile = async (file: File): Promise<boolean> => {
        if (!navigator.canShare?.({ files: [file] })) return false;
        try {
            await navigator.share({ files: [file], title: `${docLabel} ${order.order_number}`, text: receiptSummary() });
            return true;
        } catch (e: any) {
            return e?.name === "AbortError";   // she closed the sheet: done, not a failure
        }
    };

    // Share sends the PDF itself, not text. On a phone: the share sheet, with
    // the file attached — pick WhatsApp and the customer. Where a browser
    // cannot attach files (a desktop), the PDF downloads and WhatsApp opens
    // with a short message, so the file can be dropped into the chat.
    const shareReceipt = async () => {
        const file = await fetchPdfFile("orders", order.id, docSubtype);
        if (!file) return;
        if (await sharePdfFile(file)) return;
        // Preparing the file took long enough that the phone wants a fresh tap.
        if (navigator.canShare?.({ files: [file] })) { setReadyPdf(file); return; }
        saveFile(file);
        const wa = waNumber(order.customer_phone);
        if (wa) window.open(`https://wa.me/${wa}?text=${encodeURIComponent(receiptSummary())}`, "_blank");
        toast.success(`${docLabel} PDF downloaded${wa ? " — attach it in the WhatsApp chat" : ""}.`);
    };
    const copyOrderNumber = () => {
        navigator.clipboard.writeText(order.order_number)
            .then(() => toast.success("Order number copied")).catch(() => {});
    };
    const savingsPct = order.subtotal > 0 ? Math.round((order.discount_amount ?? 0) / order.subtotal * 100) : 0;
    // This detail response does not contain the outlet channel needed to
    // classify legacy NULL-bucket orders safely. Do not guess their source.
    const sourceChannel = order.sales_bucket ? orderChannel(order) : { label: "Channel not specified", kind: "unknown" };

    return (
        <div className="receipt-redesign animate-fade-in max-w-6xl mx-auto pb-24 sm:pb-12 space-y-4">

            {/* ── Dispatch authorization ────────────────────────────────────── */}
            {awaitingDispatch && (
                <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-info-50 border border-info-200 rounded-2xl px-5 py-4">
                    <div className="flex-1">
                        <p className="font-semibold text-info-900 text-sm">Awaiting dispatch authorization</p>
                        <p className="text-xs text-info-700 mt-0.5">
                            An authorized person must check the goods against this receipt before hand-over.
                            {!canAuthorizeDispatch && " You are not authorized to release goods — please get it confirmed."}
                        </p>
                    </div>
                    {canAuthorizeDispatch && (
                        <button
                            onClick={() => dispatchMutation.mutate()}
                            disabled={dispatchMutation.isPending}
                            className="btn-primary shrink-0 disabled:opacity-50"
                        >
                            {dispatchMutation.isPending ? "Authorizing…" : "✓ Confirm Dispatch"}
                        </button>
                    )}
                </div>
            )}
            {isDispatched && (
                <div className="flex items-center gap-2 bg-success-50 border border-success-200 rounded-2xl px-5 py-3">
                    <span className="text-success-700 font-semibold text-sm">✓ Dispatched</span>
                    <span className="text-xs text-success-600">
                        Goods released for hand-over{order.dispatched_at ? ` on ${new Date(order.dispatched_at).toLocaleString("en-KE")}` : ""}.
                    </span>
                </div>
            )}

            {/* ── Pending approval banner ───────────────────────────────────── */}
            {hasPendingApproval && (
                <div className="flex items-start gap-3 bg-amber-50 border border-amber-300 rounded-2xl px-5 py-4">
                    <div className="w-8 h-8 rounded-xl bg-amber-100 flex items-center justify-center shrink-0">
                        <svg className="w-4 h-4 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>
                        </svg>
                    </div>
                    <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-amber-900">
                            {pendingApprovalPayments.length} payment{pendingApprovalPayments.length > 1 ? "s" : ""} awaiting admin approval
                        </p>
                        <p className="text-xs text-amber-800 mt-0.5">This order cannot be progressed until all pending payments are reviewed.</p>
                        <Link to="/approvals" className="mt-1.5 inline-flex items-center gap-1 text-xs font-semibold text-amber-900 underline underline-offset-2 hover:text-amber-700">
                            Review in Approvals queue →
                        </Link>
                    </div>
                </div>
            )}

            {/* ── Main document shell ───────────────────────────────────────── */}
            <div className="receipt-shell rounded-2xl shadow-sm border border-line overflow-hidden">

                {/* ── Top action bar ──────────────────────────────────────────── */}
                {/* Wraps on a phone: the tags take one line, the buttons the next and
                    scroll sideways, so nothing slides under anything (owner, 2026-11-05). */}
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 sm:px-6 py-3 bg-surface-50/80 border-b border-line">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <button onClick={() => navigate("/sales/orders")}
                            className="flex items-center gap-1.5 text-xs text-surface-500 hover:text-surface-900 font-medium transition-colors shrink-0">
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
                            </svg>
                            All Orders
                        </button>
                        {(order as any).is_international && (
                            <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full bg-info-50 text-info-700 border border-info-200 shrink-0">
                                🌐 International ({order.currency_code})
                            </span>
                        )}
                        {canChangeCurrency && (
                            <button onClick={() => setShowCurrencyModal(true)}
                                className="inline-flex items-center gap-1 text-xs text-surface-500 hover:text-brand-600 font-medium transition-colors shrink-0 px-2 py-1 rounded-lg hover:bg-surface-100"
                                title="Change country / currency">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253M3 12a8.96 8.96 0 01.284-2.253"/>
                                </svg>
                                {(order as any).is_international ? "Change country" : `${order.currency_code} · Set country`}
                            </button>
                        )}
                    </div>
                    <div className="flex w-full sm:w-auto flex-wrap items-center gap-2 max-w-full -mx-1 px-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
                        <button onClick={shareReceipt} disabled={pdfLoading} className="btn-secondary btn-sm gap-1.5 px-3 sm:px-5 min-h-[44px]" title={`Send the ${docLabel.toLowerCase()} PDF to the customer`}>
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M7.217 10.907a2.25 2.25 0 100 2.186m0-2.186c.18.324.283.696.283 1.093s-.103.77-.283 1.093m0-2.186l9.566-5.314m-9.566 7.5l9.566 5.314m0 0a2.25 2.25 0 103.935 2.186 2.25 2.25 0 00-3.935-2.186zm0-12.814a2.25 2.25 0 103.933-2.185 2.25 2.25 0 00-3.933 2.185z" /></svg>
                            Share
                        </button>
                        <button onClick={downloadCustomerDoc} disabled={pdfLoading} className="btn-primary btn-sm gap-1.5 px-3 sm:px-5 min-h-[44px]"
                            title={`Download the ${docLabel.toLowerCase()} PDF to print or save`}>
                            {pdfLoading ? <Spinner size="xs" /> : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>}
                            {docLabel} PDF
                        </button>
                        {canAddPayment && (
                            <button onClick={() => setShowPaymentModal(true)}
                                className="btn-sm gap-1.5 bg-success text-white hover:bg-success/90 transition-colors rounded-lg px-3 font-medium">
                                + Add Payment
                            </button>
                        )}
                        {outstanding > 0 && !["cancelled", "voided", "refunded"].includes(order.status) && (
                            <button onClick={() => handleGetPaymentLink()} disabled={paymentLinkLoading} className="btn-secondary btn-sm gap-1.5">
                                {paymentLinkLoading ? <Spinner size="xs" /> : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" /></svg>}
                                Payment Link
                            </button>
                        )}
                        <MoreActionsMenu items={[
                            canAttachCustomer && { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"/></svg>, id: "customer", label: "Add Customer Details", group: "Order management", onClick: () => setShowCustomerModal(true) },
                            { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.056 48.056 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0" /></svg>, id: "receipt", label: "View Receipt", group: "Documents", onClick: () => setShowReceiptModal(true) },
                            { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>, id: "order-pdf", label: pdfLoading ? "Generating…" : "Download Order PDF", group: "Documents", onClick: () => downloadPdf("orders", order.id), disabled: pdfLoading },
                            { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" /></svg>, id: "invoice-pdf", label: pdfLoading ? "Generating…" : "Download Invoice PDF", group: "Documents", onClick: () => downloadPdf("orders", order.id, "invoice"), disabled: pdfLoading },
                            { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25zM6.75 12h.008v.008H6.75V12zm0 3h.008v.008H6.75V15zm0 3h.008v.008H6.75V18z"/></svg>, id: "audit", label: showAuditLog ? "Hide Audit Log" : "Audit Log", group: "Order activity", onClick: () => setShowAuditLog(v => !v) },
                            order.order_type !== "pos" && canEditOrder && { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M21.75 6.75v10.5a2.25 2.25 0 01-2.25 2.25h-15a2.25 2.25 0 01-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25m19.5 0v.243a2.25 2.25 0 01-1.07 1.916l-7.5 4.615a2.25 2.25 0 01-2.36 0L3.32 8.91a2.25 2.25 0 01-1.07-1.916V6.75" /></svg>, id: "resend", label: "Resend Confirmation", group: "Order management", onClick: () => resendMutation.mutate(), disabled: resendMutation.isPending },
                            canRefund && { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3"/></svg>, id: "refund", label: "Record refund", group: "Order management", onClick: () => setShowRefundModal(true) },
                            canEditOrder && nextStatuses.includes("refunded") && { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-3-3v6m9-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>, id: "refunded-status", label: "Mark status as refunded", group: "Order management", onClick: () => openStatusModal("refunded") },
                            canEditOrder && nextStatuses.includes("cancelled") && { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>, id: "cancel-status", label: "Cancel order", group: "Order management", onClick: () => openStatusModal("cancelled"), danger: true },
                            canVoid && { icon: <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>, id: "void", label: "Void Order", group: "Order management", onClick: () => setShowVoidModal(true), danger: true },
                        ].filter(Boolean) as MoreActionItem[]} />
                    </div>
                </div>

                {/* Direct status actions use the same guards and API as the original status control. */}
                <div className="px-4 sm:px-6 py-3 bg-white border-b border-line">
                    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                        <span className="w-full sm:w-auto text-2xs font-bold uppercase tracking-widest text-surface-500 sm:mr-1">Order progress</span>
                        {progressStatuses.map((target) => {
                            const current = order.status === target;
                            const allowed = canEditOrder && nextStatuses.includes(target);
                            const label = STATUS_FLOW[target].label;
                            const unavailableReason = !canEditOrder
                                ? "You don't have permission to update this order."
                                : current ? "This is the current status."
                                : `Not available from ${STATUS_FLOW[order.status]?.label ?? order.status}.`;
                            return (
                                <button
                                    key={target}
                                    type="button"
                                    onClick={() => openStatusModal(target)}
                                    disabled={!allowed}
                                    aria-current={current ? "step" : undefined}
                                    title={allowed ? `Mark order as ${label}` : unavailableReason}
                                    className={clsx(
                                        "inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors",
                                        current ? "border-success/30 bg-success-light text-success-dark" :
                                        allowed ? "border-brand-200 bg-brand-50 text-brand-700 hover:bg-brand-100" :
                                        "border-surface-200 bg-surface-50 text-surface-400 cursor-not-allowed"
                                    )}
                                >
                                    {current && <span aria-hidden="true">✓</span>}
                                    {label}{current && <span className="text-2xs font-medium">· Current</span>}
                                </button>
                            );
                        })}
                    </div>
                    {!canEditOrder && <p className="mt-2 text-2xs text-surface-500">You don't have permission to update this order.</p>}
                    {canEditOrder && order.status === "confirmed" && (
                        <p className="mt-2 text-2xs text-surface-500">Delivered is available after the order is shipped.</p>
                    )}
                    {canEditOrder && !progressStatuses.some((target) => nextStatuses.includes(target)) && order.status !== "completed" && (
                        <p className="mt-2 text-2xs text-surface-500">These actions are not available for the current order status.</p>
                    )}
                </div>

                {/* ── Payment link banner ───────────────────────────────────── */}
                {paymentLink && outstanding > 0 && (
                    <div className="mx-6 mt-4 flex items-center gap-3 bg-info-50 border border-info-200 rounded-xl px-4 py-3">
                        <svg className="w-4 h-4 text-info-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" /></svg>
                        <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-info-900">Customer payment link</p>
                            <a href={paymentLink} target="_blank" rel="noopener noreferrer" className="text-2xs text-info-600 hover:underline truncate block font-mono">{paymentLink}</a>
                        </div>
                        <button onClick={() => { navigator.clipboard.writeText(paymentLink).catch(() => {}); toast.success("Copied!"); }} className="btn-secondary btn-sm text-2xs gap-1 shrink-0">
                            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>Copy
                        </button>
                        <a href={paymentLink} target="_blank" rel="noopener noreferrer" className="btn-secondary btn-sm text-2xs gap-1 shrink-0">
                            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>Open
                        </a>
                    </div>
                )}

                {/* ── Hero header ───────────────────────────────────────────── */}
                <div className="receipt-hero px-4 py-4 sm:px-6 sm:py-5">
                    <div className="receipt-hero-layout">
                        <div className="min-w-0">
                            <p className="text-2xs font-bold tracking-[0.18em] text-surface-400 uppercase mb-1.5">Bethany House</p>
                            {/* Lead with WHO the order is for — a name reads faster than a
                                SKU. The order number drops to a small mono caps line just
                                beneath it. No customer attached → the number is the identity. */}
                            {order.customer_name ? (
                                <>
                                    <h1 className="text-2xl sm:text-3xl font-bold text-surface-900 tracking-tight leading-none truncate">{order.customer_name}</h1>
                                    <button type="button" onClick={copyOrderNumber} title="Copy order number"
                                        className="group inline-flex items-center gap-1.5 mt-1.5 text-xs font-mono font-semibold text-surface-400 uppercase tracking-wider hover:text-surface-600 transition-colors">
                                        {order.order_number}
                                        <svg className="w-3 h-3 opacity-0 group-hover:opacity-100 transition-opacity" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
                                    </button>
                                </>
                            ) : (
                                <h1 className="text-2xl sm:text-3xl font-bold font-mono text-surface-900 tracking-tight leading-none">{order.order_number}</h1>
                            )}
                            <div className="flex flex-wrap items-center gap-2 mt-3">
                                <span className={clsx("inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-full border",
                                    order.status === "completed"  ? "bg-success-light text-success-dark border-success/20" :
                                    order.status === "shipped"    ? "bg-accent-50 text-accent-700 border-accent-200" :
                                    order.status === "confirmed"  ? "bg-info-50 text-info-700 border-info-200" :
                                    order.status === "processing" ? "bg-brand-50 text-brand-700 border-brand-200" :
                                    order.status === "pending"    ? "bg-warning-light text-warning-dark border-warning/20" :
                                    order.status === "cancelled"  ? "bg-danger-light text-danger border-danger/20" :
                                    "bg-surface-100 text-surface-500 border-surface-200")}>
                                    <span className={clsx("w-1.5 h-1.5 rounded-full",
                                        order.status === "completed"  ? "bg-success" :
                                        order.status === "shipped"    ? "bg-accent-500" :
                                        order.status === "confirmed"  ? "bg-info-500" :
                                        order.status === "processing" ? "bg-brand-500" :
                                        order.status === "pending"    ? "bg-warning" :
                                        order.status === "cancelled"  ? "bg-danger" : "bg-surface-400")} />
                                    {STATUS_FLOW[order.status]?.label ?? order.status}
                                </span>
                                <span className="inline-flex items-center gap-1.5 text-xs text-surface-500 font-medium bg-surface-50 border border-line px-2.5 py-1.5 rounded-full">
                                    <ReceiptChannelIcon kind={sourceChannel.kind} />
                                    {sourceChannel.label}
                                    {order.outlet_name && <><span className="text-surface-500">·</span><span>{order.outlet_name}</span></>}
                                </span>
                                {order.production_orders && order.production_orders.length > 0 && (
                                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-full bg-accent-50 text-accent-700 border border-accent-200">
                                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18"/></svg>
                                        {order.production_orders.length} production order{order.production_orders.length !== 1 ? "s" : ""}
                                    </span>
                                )}
                                {order.invoice_document && (
                                    <button
                                        type="button"
                                        onClick={() => downloadPdf("orders", order.id, "invoice")}
                                        disabled={pdfLoading}
                                        className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-full bg-brand-50 text-brand-700 border border-brand-200 hover:bg-brand-100 disabled:opacity-60"
                                        title="Download the invoice PDF"
                                    >
                                        Invoice {order.invoice_document.number}
                                    </button>
                                )}
                            </div>
                        </div>
                        <div className="receipt-hero-total">
                            <p className="text-2xs text-surface-400 uppercase tracking-wide font-semibold mb-1">
                                {outstanding > 0 ? "Amount Due" : "Total Charged"}
                            </p>
                            <p className={clsx("text-3xl sm:text-4xl font-bold tabular-nums tracking-tight",
                                outstanding > 0 ? "text-danger" : "text-surface-900")}>
                                {fmt(outstanding > 0 ? outstanding : order.total_amount, cc)}
                            </p>
                            <div className="flex items-center gap-2 mt-2.5 sm:justify-end flex-wrap">
                                <span className={clsx("text-xs font-semibold px-3 py-1 rounded-full",
                                    order.payment_status === "paid"    ? "bg-success-light text-success-dark" :
                                    order.payment_status === "deposit" ? "bg-info-50 text-info-700" :
                                    order.payment_status === "partial" ? "bg-warning-light text-warning-dark" :
                                    "bg-surface-100 text-surface-500")}>
                                    {order.payment_status === "deposit" ? "Deposit paid" :
                                     order.payment_status === "partial" ? "Partially paid" :
                                     order.payment_status === "paid"    ? "Paid in full" :
                                     order.payment_status === "pending" ? "Unpaid" :
                                     (order.payment_status?.replace(/_/g, " ") || "Status unavailable")}
                                </span>
                                <span className="font-mono text-xs text-surface-400 font-bold">{cc}</span>
                            </div>
                            <p className="text-2xs text-surface-400 mt-2">
                                {new Date(order.created_at).toLocaleDateString("en-KE", { dateStyle: "long" })}
                            </p>
                        </div>
                    </div>
                </div>

                {/* ── Body ─────────────────────────────────────────────────── */}
                <div className="receipt-body">

                    {/* ══ LEFT COLUMN ══════════════════════════════════════════ */}
                    <div className={clsx("receipt-main p-3 sm:p-5 space-y-3 min-w-0", !order.status_history?.length && "receipt-main--no-history")}>

                        {/* Bill To / Ship To */}
                        <div className="receipt-card receipt-customer grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                                <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2.5 flex items-center gap-1.5">
                                    Bill To
                                    {customerCaptured && (
                                        <span className="inline-flex items-center gap-0.5 text-2xs font-semibold text-surface-400 normal-case tracking-normal" title="Customer details are captured and locked for this order.">
                                            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" /></svg>
                                            Locked
                                        </span>
                                    )}
                                </p>
                                {order.customer_name ? (
                                    <div className="flex items-start gap-3">
                                        <div className="w-8 h-8 rounded-lg bg-surface-100 flex items-center justify-center shrink-0 text-surface-500 font-bold text-sm">
                                            {order.customer_name.charAt(0).toUpperCase()}
                                        </div>
                                        <div className="space-y-0.5">
                                            <p className="text-sm font-semibold text-surface-900">{order.customer_name}</p>
                                            {order.customer_email && <p className="text-xs text-surface-500">{order.customer_email}</p>}
                                            {(order.customer_phone || chatUrl) && (
                                                <div className="flex items-center gap-2.5 pt-0.5 flex-wrap">
                                                    {/* Contact links route INTO Neema Agent, where the history and
                                                        the agent live — not the OS dialer or the staff member's own
                                                        WhatsApp.

                                                        BOTH the number and the chip open the customer's CHAT, keyed
                                                        on the ORDER NUMBER. A Meta customer's thread is keyed by a
                                                        page-scoped id and the phone on the order may key nothing:
                                                        a real Messenger buyer had a Central African Republic phone
                                                        and a 17-digit PSID thread, so a phone-keyed link could never
                                                        reach her. The order number resolves every time. */}
                                                    {order.customer_phone && (
                                                        chatUrl ? (
                                                            <a href={chatUrl} target="_blank" rel="noopener noreferrer"
                                                                title={`Open this customer's ${chatLabel} chat in Neema Agent`}
                                                                className="inline-flex items-center gap-1 text-xs text-brand-600 hover:underline">
                                                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 002.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 01-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 00-1.091-.852H4.5A2.25 2.25 0 002.25 4.5v2.25z" /></svg>
                                                                {order.customer_phone}
                                                            </a>
                                                        ) : (
                                                            <span className="inline-flex items-center gap-1 text-xs text-surface-500">
                                                                {order.customer_phone}
                                                            </span>
                                                        )
                                                    )}
                                                    {chatUrl && (
                                                        <a href={chatUrl} target="_blank" rel="noopener noreferrer"
                                                            title={`Open this customer's ${chatLabel} chat in Neema Agent`}
                                                            className="inline-flex items-center gap-1 text-xs font-medium text-success-600 hover:underline">
                                                            <svg className="w-3 h-3" viewBox="0 0 24 24" fill="currentColor"><path d="M17.6 6.3A7.9 7.9 0 0012 4a8 8 0 00-6.9 12l-1 3.6 3.7-1a8 8 0 003.2.7h.1a8 8 0 006.6-12.9zM12 18.5a6.6 6.6 0 01-3.4-.9l-.2-.1-2.2.6.6-2.1-.2-.3a6.6 6.6 0 1112.1-3.7 6.6 6.6 0 01-6.7 6.5zm3.6-4.9c-.2-.1-1.2-.6-1.3-.6-.2-.1-.3-.1-.4.1l-.6.7c-.1.1-.2.2-.4.1a5.4 5.4 0 01-2.7-2.3c-.2-.3.2-.3.5-1 0-.1 0-.2 0-.3l-.6-1.4c-.1-.3-.3-.3-.4-.3h-.4a.7.7 0 00-.5.2 2 2 0 00-.6 1.5c0 .9.6 1.7.7 1.8.1.2 1.3 2 3.1 2.8 1.2.5 1.6.5 2.2.4.4 0 1.2-.5 1.3-.9.2-.5.2-.9.1-.9 0-.1-.1-.1-.3-.2z"/></svg>
                                                            {chatLabel}
                                                        </a>
                                                    )}
                                                    {callsUrl && (
                                                        <a href={callsUrl} target="_blank" rel="noopener noreferrer"
                                                            title="Call history in Neema Agent"
                                                            className="text-2xs text-surface-500 hover:underline">Calls</a>
                                                    )}
                                                </div>
                                            )}
                                            {/* customer_id, not user_id: user_id is a web login (no order in
                                                production has one), so this link never appeared on the 632
                                                orders linked to a customer — and /sales/customers/:id reads
                                                customers.id. Reports build, 2026-10-01. */}
                                            {order.customer_id && (
                                                <button onClick={() => navigate(`/sales/customers/${order.customer_id}`)}
                                                    className="text-2xs text-brand-500 hover:underline mt-1 block">View profile →</button>
                                            )}
                                        </div>
                                    </div>
                                ) : (
                                    <div className="flex items-center gap-2">
                                        <div className="w-8 h-8 rounded-lg bg-surface-100 flex items-center justify-center shrink-0">
                                            <svg className="w-4 h-4 text-surface-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}><path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" /></svg>
                                        </div>
                                        <div className="space-y-1">
                                            <p className="text-xs text-surface-400 italic">Walk-in / Guest</p>
                                            {canAttachCustomer && (
                                                <button onClick={() => setShowCustomerModal(true)}
                                                    className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline">
                                                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
                                                    Add customer details
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>
                            {order.shipping_address ? (
                                <div>
                                    <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2.5">Ship To</p>
                                    <div className="text-xs text-surface-600 space-y-0.5">
                                        <p className="font-semibold text-surface-900">{order.shipping_address.name}</p>
                                        <p>{order.shipping_address.address_line_1}</p>
                                        {order.shipping_address.address_line_2 && <p>{order.shipping_address.address_line_2}</p>}
                                        <p>{order.shipping_address.city}{order.shipping_address.state ? `, ${order.shipping_address.state}` : ""}</p>
                                        <p>{order.shipping_address.country}</p>
                                    </div>
                                </div>
                            ) : order.cashier_name ? (
                                <div>
                                    <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest mb-2.5">Served By</p>
                                    <div className="flex items-center gap-2">
                                        <div className="w-8 h-8 rounded-lg bg-brand-50 flex items-center justify-center shrink-0 text-brand-600 font-bold text-sm">
                                            {order.cashier_name.charAt(0).toUpperCase()}
                                        </div>
                                        <p className="text-sm font-medium text-surface-700">{order.cashier_name}</p>
                                    </div>
                                </div>
                            ) : null}
                        </div>

                        {/* Items */}
                        <div className="receipt-card receipt-items">
                            <div className="flex items-center gap-2 mb-4">
                                <div className="w-6 h-6 rounded-lg bg-surface-100 flex items-center justify-center">
                                    <svg className="w-3.5 h-3.5 text-brand-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M5 8h14l1 12H4L5 8zm4 0V6a3 3 0 016 0v2"/></svg>
                                </div>
                                <p className="text-xs font-bold text-surface-700 uppercase tracking-widest">Items &amp; totals</p>
                                {canEditItems && (
                                    <button
                                        onClick={() => { setItemsDraft(beginDraft()); setShowAddItem(true); }}
                                        className="ml-auto inline-flex items-center gap-1 text-2xs font-semibold text-brand-600 hover:text-white hover:bg-brand-600 border border-brand-300 rounded-full px-2.5 py-1 transition-colors"
                                    >
                                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4"/></svg>
                                        Add
                                    </button>
                                )}
                            </div>
                            <div className="rounded-xl border border-line overflow-hidden">
                                <p className="receipt-table-hint sm:hidden">Swipe if needed to see all columns →</p>
                                <div className="relative overflow-x-auto" tabIndex={0} role="region" aria-label="Order items; scroll horizontally for prices">
                                <table className={clsx("receipt-items-table w-full text-xs", itemsDraft ? "receipt-items-edit min-w-[560px]" : "min-w-[320px]")}>
                                    <thead>
                                        <tr className="bg-surface-50 border-b border-line">
                                            <th className="text-left px-4 py-2.5 font-semibold text-surface-500 w-6">#</th>
                                            <th className="text-left px-4 py-2.5 font-semibold text-surface-500">Description</th>
                                            <th className="text-right px-4 py-2.5 font-semibold text-surface-500 w-10">Qty</th>
                                            <th className="text-right px-4 py-2.5 font-semibold text-surface-500 w-14">Tax</th>
                                            <th className="text-right px-4 py-2.5 font-semibold text-surface-500 w-24">Unit</th>
                                            <th className="text-right px-4 py-2.5 font-semibold text-surface-500 w-24">Total</th>
                                            {canEditItems && <th className="px-2 py-2.5 w-8" aria-label="Actions" />}
                                        </tr>
                                    </thead>
                                    {/* Read mode. As soon as anything is staged the draft table
                                        below takes over, so the operator only ever sees one
                                        version of the truth at a time. */}
                                    {!itemsDraft && (
                                    <tbody className="divide-y divide-line">
                                        {(order.items ?? []).map((item: any, i: number) => (
                                            <tr key={item.id ?? i} className="hover:bg-surface-50/50 transition-colors">
                                                <td className="px-4 py-3 text-surface-500 align-top">{i + 1}</td>
                                                <td className="px-4 py-3 align-top">
                                                    <div className="flex items-start gap-2.5">
                                                        {item.image_url && <img src={item.image_url} alt="" className="w-9 h-9 rounded-lg object-contain bg-surface-100 shrink-0 mt-0.5 border border-line" />}
                                                        <div>
                                                            <p className="font-semibold text-surface-900">{item.product_name}</p>
                                                            {item.variant_name && <p className="text-surface-400 mt-0.5">{item.variant_name}</p>}
                                                            {item.sku && <p className="text-surface-500 font-mono mt-0.5 text-2xs">SKU: {item.sku}</p>}
                                                            <div className="flex flex-wrap gap-1 mt-1">
                                                                {item.discount_amount > 0 && (
                                                                    <span className="inline-flex items-center text-2xs font-medium text-warning-dark bg-warning-light px-1.5 py-0.5 rounded">
                                                                        Disc: -{fmt(item.discount_amount, "")}
                                                                    </span>
                                                                )}
                                                                {(item as any).price_adjusted && (
                                                                    <span className="inline-flex items-center text-2xs font-medium text-brand-700 bg-brand-100 px-1.5 py-0.5 rounded" title={`Original: ${fmt((item as any).original_price ?? 0, "")}`}>
                                                                        ✎ Adjusted
                                                                    </span>
                                                                )}
                                                                {item.tax_name && (
                                                                    <span className="inline-flex items-center text-2xs font-medium text-surface-500 bg-surface-100 px-1.5 py-0.5 rounded">
                                                                        {item.tax_name}{item.tax_rate ? ` ${item.tax_rate}%` : ""}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            {/* Made-to-Order: already in production → chip; else a per-row toggle. */}
                                                            {item.production_order_id ? (
                                                                <Link to={`/production/orders/${item.production_order_id}`}
                                                                    className="inline-flex items-center gap-1 mt-1.5 text-2xs font-semibold text-accent-700 bg-accent-50 border border-accent-200 rounded-full px-2 py-0.5 hover:bg-accent-100 transition-colors">
                                                                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M11 4h2m-1 0v4m0 0a4 4 0 100 8 4 4 0 000-8zm-6.5 8H4m16 0h-1.5"/></svg>
                                                                    In production →
                                                                </Link>
                                                            ) : canRaiseProduction && item.is_producible ? (
                                                                <button onClick={() => setProductionItem(item)}
                                                                    className="inline-flex items-center gap-1 mt-1.5 text-2xs font-semibold text-brand-600 hover:text-white hover:bg-brand-600 border border-brand-300 rounded-full px-2 py-0.5 transition-colors">
                                                                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4"/></svg>
                                                                    MTO · Send to production
                                                                </button>
                                                            ) : null}
                                                        </div>
                                                    </div>
                                                </td>
                                                <td data-label="Quantity" aria-label={`Quantity: ${item.quantity}`} className="px-4 py-3 text-right text-surface-600 align-top tabular-nums font-medium">{item.quantity}</td>
                                                <td data-label="Tax" aria-label={`Tax: ${(item.tax_rate ?? 0) > 0 ? `${item.tax_rate}%` : "none"}`} className="px-4 py-3 text-right align-top">
                                                    {(item.tax_rate ?? 0) > 0
                                                        ? <span className="text-2xs font-semibold text-surface-500 bg-surface-100 rounded-full px-2 py-0.5">{item.tax_rate}%</span>
                                                        : <span className="text-2xs text-surface-200">—</span>
                                                    }
                                                </td>
                                                <td data-label="Unit price" className="px-4 py-3 text-right align-top">
                                                    <span className="sr-only">Unit price: </span>
                                                    {adjustingItemId === item.id ? (
                                                        <div className="flex items-center justify-end gap-1">
                                                            <input
                                                                type="number"
                                                                min={item.original_price ?? item.unit_price}
                                                                step="0.01" inputMode="decimal"
                                                                value={priceInput}
                                                                onChange={e => setPriceInput(e.target.value)}
                                                                onKeyDown={e => {
                                                                    if (e.key === "Enter") { const p = parseFloat(priceInput); if (!isNaN(p)) adjustPriceMutation.mutate({ itemId: item.id, price: p }); }
                                                                    if (e.key === "Escape") setAdjustingItemId(null);
                                                                }}
                                                                autoFocus
                                                                className="w-24 text-xs border border-brand-300 rounded px-2 py-1 focus:outline-none focus:border-brand-500 bg-brand-50 text-right tabular-nums"
                                                            />
                                                            <button onClick={() => { const p = parseFloat(priceInput); if (!isNaN(p)) adjustPriceMutation.mutate({ itemId: item.id, price: p }); }} disabled={adjustPriceMutation.isPending} className="text-xs font-semibold text-brand-700 hover:text-brand-900">{adjustPriceMutation.isPending ? "…" : "Set"}</button>
                                                            <button onClick={() => setAdjustingItemId(null)} className="text-xs text-surface-400 hover:text-surface-600">✕</button>
                                                        </div>
                                                    ) : (
                                                        <div className="flex items-center justify-end gap-1 group">
                                                            <div className="text-right">
                                                                <span className="tabular-nums text-surface-600">{fmt(item.unit_price, "")}</span>
                                                                {(item as any).price_adjusted && (item as any).original_price && (
                                                                    <p className="text-2xs text-brand-500" title="Price was manually adjusted">
                                                                        was {fmt((item as any).original_price, "")}
                                                                    </p>
                                                                )}
                                                            </div>
                                                            {order.payment_status === "pending" && (
                                                                <button onClick={() => { setAdjustingItemId(item.id); setPriceInput(String(item.unit_price)); }} title="Adjust price (upward only)" className="opacity-0 group-hover:opacity-100 transition-opacity text-brand-400 hover:text-brand-600 ml-1">
                                                                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                                                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z" />
                                                                    </svg>
                                                                </button>
                                                            )}
                                                        </div>
                                                    )}
                                                </td>
                                                <td data-label="Line total" className="px-4 py-3 text-right font-bold text-surface-900 align-top tabular-nums">
                                                    <span className="sr-only">Line total: </span>
                                                    {fmt((item.unit_price ?? 0) * (item.quantity ?? 1) - (item.discount_amount ?? 0) + ((order.prices_include_tax ?? true) ? 0 : (item.tax_amount ?? 0)), "")}
                                                </td>
                                                {canEditItems && (
                                                    <td className="px-2 py-3 align-top">
                                                        <LineActionsMenu
                                                            disabled={!!item.production_order_id}
                                                            disabledHint="This line is in production — amend the production order instead."
                                                            onEdit={() => {
                                                                setItemsDraft(beginDraft());
                                                                setEditingLineKey(`existing-${item.id}`);
                                                            }}
                                                            onDelete={() =>
                                                                setItemsDraft(beginDraft().filter(l => l.id !== item.id))
                                                            }
                                                        />
                                                    </td>
                                                )}
                                            </tr>
                                        ))}
                                    </tbody>
                                    )}

                                    {/* Staged edits. Quantities, prices and discounts are inputs
                                        here; the money column is a PREVIEW of the line's own net
                                        value, never the order total — that comes back from the
                                        server when Update is pressed. */}
                                    {itemsDraft && (
                                    <tbody className="divide-y divide-line">
                                        {itemsDraft.map((l, i) => {
                                            const editing = editingLineKey === l.key || l.isNew;
                                            const set = (patch: Partial<DraftLine>) =>
                                                setItemsDraft(d => (d ?? []).map(x => x.key === l.key ? { ...x, ...patch } : x));
                                            return (
                                                <tr key={l.key} className={clsx(l.isNew && "bg-success-50/40")}>
                                                    <td className="px-4 py-3 text-surface-500 align-top">{i + 1}</td>
                                                    <td className="px-4 py-3 align-top">
                                                        <p className="font-semibold text-surface-900">{l.product_name}</p>
                                                        {l.variant_name && <p className="text-surface-400 mt-0.5">{l.variant_name}</p>}
                                                        {l.sku && <p className="text-surface-500 font-mono mt-0.5 text-2xs">SKU: {l.sku}</p>}
                                                        {l.isNew && (
                                                            <span className="inline-flex items-center mt-1 text-2xs font-bold text-success-dark bg-success-light px-1.5 py-0.5 rounded">NEW</span>
                                                        )}
                                                        {editing && (
                                                            <label className="flex items-center gap-1.5 mt-2 text-2xs text-surface-500">
                                                                Line discount
                                                                <input
                                                                    type="number" min={0} step="0.01" value={l.discount_amount}
                                                                    disabled={l.pricePending && l.discount_amount === 0}
                                                                    title={l.pricePending ? "The server must calculate this price before a line discount can be added." : undefined}
                                                                    max={discountCap !== null ? lineDiscountRoom(l) : undefined}
                                                                    onChange={e => set({ discount_amount: Math.min(
                                                                        Math.max(0, Number(e.target.value) || 0),
                                                                        lineDiscountRoom(l),
                                                                    ) })}
                                                                    className="w-24 border border-line rounded px-2 py-0.5 text-right tabular-nums focus:outline-none focus:border-brand-500"
                                                                />
                                                                {discountCap !== null && (
                                                                    <span className="text-surface-400" title="Larger discounts are set by the owner.">
                                                                        {discountCapHint(discountCap)} of the line
                                                                    </span>
                                                                )}
                                                                {l.pricePending && l.discount_amount > 0 && <span role="alert">Clear the discount or enter a price.</span>}
                                                            </label>
                                                        )}
                                                    </td>
                                                    <td className="px-4 py-3 text-right align-top tabular-nums">
                                                        {editing ? (
                                                            <input
                                                                type="number" min={1} step={1} value={l.quantity}
                                                                onChange={e => set({ quantity: Math.max(1, Number(e.target.value) || 1) })}
                                                                className="w-14 text-xs border border-brand-300 bg-brand-50 rounded px-1.5 py-1 text-right tabular-nums focus:outline-none focus:border-brand-500"
                                                            />
                                                        ) : (
                                                            <span className="text-surface-600 font-medium">{l.quantity}</span>
                                                        )}
                                                    </td>
                                                    <td className="px-4 py-3 text-right align-top">
                                                        {(l.tax_rate ?? 0) > 0
                                                            ? <span className="text-2xs font-semibold text-surface-500 bg-surface-100 rounded-full px-2 py-0.5">{l.tax_rate}%</span>
                                                            : <span className="text-2xs text-surface-200">—</span>}
                                                    </td>
                                                    <td className="px-4 py-3 text-right align-top">
                                                        {editing ? (
                                                            <input
                                                                type="number" min={0} step="0.01"
                                                                value={l.unitPriceText ?? (l.isNew && l.useCataloguePrice ? "" : l.unit_price)}
                                                                placeholder={l.isNew && l.useCataloguePrice ? (l.pricePending ? "On update" : String(l.unit_price)) : undefined}
                                                                aria-invalid={l.unitPriceInvalid || undefined}
                                                                onChange={e => set(stagedOrderItemPriceDecision(e.target.value, l))}
                                                                className="w-24 text-xs border border-brand-300 bg-brand-50 rounded px-2 py-1 text-right tabular-nums focus:outline-none focus:border-brand-500"
                                                            />
                                                        ) : (
                                                            <span className="tabular-nums text-surface-600">{fmt(l.unit_price, "")}</span>
                                                        )}
                                                    </td>
                                                    <td className="px-4 py-3 text-right font-bold text-surface-900 align-top tabular-nums">
                                                        {l.unitPriceInvalid ? "Enter a price" : l.pricePending ? "Calculated on update" : fmt(draftLineNet(l), "")}
                                                    </td>
                                                    <td className="px-2 py-3 align-top">
                                                        <LineActionsMenu
                                                            disabled={!!l.production_order_id}
                                                            disabledHint="This line is in production — amend the production order instead."
                                                            onEdit={() => setEditingLineKey(l.key)}
                                                            onDelete={() => setItemsDraft(d => (d ?? []).filter(x => x.key !== l.key))}
                                                        />
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                        {itemsDraft.length === 0 && (
                                            <tr>
                                                <td colSpan={7} className="px-4 py-6 text-center text-2xs text-surface-400">
                                                    An order must keep at least one line. Void the order instead of emptying it.
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                    )}
                                </table>
                                </div>

                                {/* Commit bar. Server-authoritative: pressing Update sends the
                                    whole desired line set and the page redraws from the reply. */}
                                {itemsDraft && (
                                    <div className="border-t border-line bg-surface-50 px-4 py-3 space-y-2.5">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <button
                                                onClick={() => setShowAddItem(true)}
                                                className="inline-flex items-center gap-1 text-2xs font-semibold text-brand-600 hover:text-white hover:bg-brand-600 border border-brand-300 rounded-full px-2.5 py-1 transition-colors"
                                            >
                                                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4"/></svg>
                                                Add another
                                            </button>
                                            <label className="inline-flex items-center gap-1.5 text-2xs font-medium text-surface-600">
                                                Order discount
                                                <input
                                                    type="number" min={0} step={1} inputMode="numeric"
                                                    value={itemsOrderDiscount ?? String(Number(order.discount_amount ?? 0))}
                                                    onChange={e => setItemsOrderDiscount(e.target.value)}
                                                    className="w-24 text-right text-xs border border-line rounded-lg px-2 py-1.5 tabular-nums focus:outline-none focus:border-brand-500"
                                                    aria-label="Order discount"
                                                />
                                            </label>
                                            <input
                                                value={itemsReason}
                                                onChange={e => setItemsReason(e.target.value)}
                                                placeholder="Why is this changing? (recorded in the audit trail)"
                                                className="flex-1 min-w-[200px] text-xs border border-line rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-brand-500"
                                            />
                                        </div>
                                        <div className="flex items-center justify-between gap-3">
                                            <p className="text-2xs text-surface-500">
                                                Totals, tax, stock and the balance due are recalculated by the server when you press Update.
                                            </p>
                                            <div className="flex items-center gap-2 shrink-0">
                                                <button
                                                    onClick={() => {
                                                        setItemsDraft(null); setEditingLineKey(null); setItemsReason(""); setItemsOrderDiscount(null);
                                                        setItemsConfirm(null); setItemsConfirmed({ paid: false, shipped: false });
                                                    }}
                                                    disabled={updateItemsMutation.isPending}
                                                    className="btn-secondary btn-sm"
                                                >
                                                    Cancel
                                                </button>
                                                <button
                                                    onClick={() => updateItemsMutation.mutate(itemsConfirmed)}
                                                    disabled={updateItemsMutation.isPending || itemsDraft.length === 0 || itemsDraft.some(l => l.unitPriceInvalid || (l.pricePending && l.discount_amount > 0))}
                                                    className="btn-primary btn-sm disabled:opacity-40"
                                                >
                                                    {updateItemsMutation.isPending ? "Updating…" : "Update"}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* What the server actually did — including a payment mismatch it
                                wants a human to notice. Shown until the next edit. */}
                            {itemsResult && !itemsDraft && (
                                <div className={clsx(
                                    "mt-3 rounded-xl border px-3 py-2.5 text-2xs",
                                    itemsResult.overpaid > 0
                                        ? "border-warning bg-warning-light text-warning-dark"
                                        : "border-success-200 bg-success-50 text-success-700",
                                )}>
                                    <p className="font-bold mb-1">Last item correction result</p>
                                    <p className="font-bold">
                                        {itemsResult.added} added · {itemsResult.updated} changed · {itemsResult.removed} removed
                                    </p>
                                    <p className="mt-0.5">
                                        New total {fmt(itemsResult.total_amount, cc)} · paid {fmt(itemsResult.amount_paid, cc)}
                                        {itemsResult.balance > 0 && <> · balance due {fmt(itemsResult.balance, cc)}</>}
                                        {itemsResult.previous_payment_status !== itemsResult.payment_status && (
                                            <> · payment status {itemsResult.previous_payment_status} → <strong>{itemsResult.payment_status}</strong></>
                                        )}
                                    </p>
                                    {itemsResult.overpaid > 0 && (
                                        <p className="mt-1 font-bold">
                                            ⚠ At that update, {fmt(itemsResult.overpaid, cc)} was reported as collected above the new total, and a refund was reported due. Check the current order before processing a refund.
                                        </p>
                                    )}
                                    {itemsResult.discount_clamped && (
                                        <p className="mt-1">The cart discount exceeded the new subtotal and was reduced to match it.</p>
                                    )}
                                </div>
                            )}
                            {/* Totals */}
                            <div className="mt-4 flex justify-end">
                                <div className="w-64 space-y-1.5 text-xs">
                                    <div className="flex justify-between text-surface-500 py-1.5 border-b border-surface-50">
                                        <span>Subtotal</span><span className="tabular-nums font-medium text-surface-700">{fmt(order.subtotal, cc)}</span>
                                    </div>
                                    {(order.discount_amount > 0 || canEditItems) && (
                                        <div className="flex justify-between text-warning-dark py-1.5 border-b border-surface-50">
                                            <span className="flex items-center gap-1.5">Discount
                                                {/* Opens the items editor with the order discount field:
                                                    the server recalculates tax, total and balance. */}
                                                {canEditItems && !itemsDraft && (
                                                    <button
                                                        onClick={() => { setItemsDraft(beginDraft()); setItemsOrderDiscount(String(Number(order.discount_amount ?? 0))); }}
                                                        className="text-brand-500 hover:underline text-2xs"
                                                    >{order.discount_amount > 0 ? "edit" : "+ add"}</button>
                                                )}
                                            </span>
                                            <span className="tabular-nums">-{fmt(order.discount_amount ?? 0, cc)}</span>
                                        </div>
                                    )}
                                    <div className="flex justify-between text-surface-500 py-1.5 border-b border-surface-50">
                                        <span className="flex items-center gap-1.5">Shipping
                                            {/* Shipping can be attached even after the receipt is paid —
                                                made-to-order freight is only known after production. It
                                                re-opens a balance without touching the goods or payments. */}
                                            {canSetShippingFee && !["cancelled", "voided", "refunded"].includes(order.status) && (
                                                <button onClick={() => setShowShippingModal(true)} className="text-brand-500 hover:underline text-2xs">{order.shipping_amount > 0 ? "edit" : "+ add"}</button>
                                            )}
                                        </span>
                                        <span className="tabular-nums text-right">
                                            {order.shipping_method && <span className="text-surface-400 mr-1.5 font-normal">{order.shipping_method}</span>}
                                            {fmt(order.shipping_amount ?? 0, cc)}
                                        </span>
                                    </div>
                                    {order.tax_amount > 0 && (
                                        <div className="flex justify-between text-surface-500 py-1.5 border-b border-surface-50">
                                            <span className="flex items-center gap-1.5">Tax
                                                {order.prices_include_tax
                                                    ? <span className="text-2xs bg-surface-100 text-surface-400 rounded px-1 py-0.5">incl.</span>
                                                    : <span className="text-2xs bg-warning-light text-warning-dark rounded px-1 py-0.5">excl.</span>
                                                }
                                            </span>
                                            <span className="tabular-nums">{fmt(order.tax_amount, cc)}</span>
                                        </div>
                                    )}
                                    {(order.tax_breakdown ?? []).length > 1 && (
                                        <div className="space-y-0.5 pb-1 border-b border-surface-50">
                                            {(order.tax_breakdown ?? []).map((b, i) => (
                                                <div key={i} className="flex justify-between text-2xs text-surface-400 pl-2">
                                                    <span>@ {b.rate}%</span><span className="tabular-nums">{fmt(b.amount, cc)}</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    <div className="flex justify-between font-bold text-sm pt-2 border-t-2 border-surface-900">
                                        <span>Total</span><span className="tabular-nums text-surface-900">{fmt(order.total_amount, cc)}</span>
                                    </div>
                                    {(order.discount_amount ?? 0) > 0 && (
                                        <div className="flex items-center justify-center gap-1.5 mt-2 rounded-lg bg-success-50 border border-success-200 px-2 py-1.5 text-2xs font-semibold text-success-700">
                                            <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 005.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 009.568 3z" /><path strokeLinecap="round" strokeLinejoin="round" d="M6 6h.008v.008H6V6z" /></svg>
                                            You saved {fmt(order.discount_amount, cc)}{savingsPct > 0 ? ` · ${savingsPct}%` : ""}
                                        </div>
                                    )}
                                    {totalPaid > 0 && <div className="flex justify-between text-success-dark font-medium pt-1"><span>Paid</span><span className="tabular-nums">{fmt(totalPaid, cc)}</span></div>}
                                    {outstanding > 0 && <div className="flex justify-between text-danger font-bold text-sm pt-1 border-t border-danger/20"><span>Balance Due</span><span className="tabular-nums">{fmt(outstanding, cc)}</span></div>}
                                    {order.deposit_amount && (
                                        <div className="flex justify-between text-surface-400 text-2xs pt-1">
                                            <span className="flex items-center gap-1.5">Min. Deposit {canSetDeposit && order.payment_status !== "paid" && <button onClick={() => setShowDepositModal(true)} className="text-brand-500 hover:underline">edit</button>}</span>
                                            <span className="tabular-nums">{fmt(order.deposit_amount, cc)}</span>
                                        </div>
                                    )}
                                    {order.balance_due_date && (
                                        <div className={clsx("flex justify-between text-2xs", new Date(order.balance_due_date) < new Date() ? "text-danger font-semibold" : "text-surface-400")}>
                                            <span>Balance due by</span>
                                            <span>{new Date(order.balance_due_date).toLocaleDateString("en-KE", { dateStyle: "medium" })}</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                    {/* Order, payment and status details */}
                    <div className="receipt-sidebar receipt-metadata min-w-0">
                        <div className="receipt-facts" aria-label="Order and payment summary">
                            <span><b>Order</b> {order.order_number}</span><span><b>Channel</b> {sourceChannel.label}</span>
                            <span><b>Payment</b> {receiptPaymentMethod(order.payment_method).label} · {order.payment_status === "paid" ? "Paid in full" : order.payment_status === "partial" || order.payment_status === "deposit" ? "Partially paid" : order.payment_status === "pending" ? "Pending" : (order.payment_status || "Status unavailable")}</span>
                            <span><b>Status</b> {STATUS_FLOW[order.status]?.label ?? order.status}</span>
                        </div>
                        <details className="receipt-more-details"><summary>More order and payment details</summary><div className="receipt-metadata-grid">

                        {/* Order Details card */}
                        <div className="bg-white rounded-xl border border-line overflow-hidden">
                            <div className="px-4 py-2.5 border-b border-line bg-surface-50">
                                <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest">Order Details</p>
                            </div>
                            <div className="px-4 py-3 space-y-2.5 text-xs">
                                <div className="flex justify-between items-baseline gap-2">
                                    <span className="text-surface-400 shrink-0">Order #</span>
                                    <span className="font-mono font-bold text-surface-900 text-right break-all">{order.order_number}</span>
                                </div>
                                <div className="flex justify-between gap-2">
                                    <span className="text-surface-400 shrink-0">Channel</span>
                                    <span className="text-surface-700 flex items-center gap-1">
                                        <ReceiptChannelIcon kind={sourceChannel.kind} />
                                        {sourceChannel.label}
                                    </span>
                                </div>
                                {order.outlet_name && <div className="flex justify-between gap-2"><span className="text-surface-400 shrink-0">Outlet</span><span className="text-surface-700 text-right">{order.outlet_name}</span></div>}
                                {order.cashier_name && <div className="flex justify-between gap-2"><span className="text-surface-400 shrink-0">Cashier</span><span className="text-surface-700">{order.cashier_name}</span></div>}
                                <div className="flex justify-between gap-2"><span className="text-surface-400 shrink-0">Placed</span><span className="text-surface-700 text-right">{new Date(order.created_at).toLocaleString("en-KE", {dateStyle:"medium",timeStyle:"short"})}</span></div>
                                {order.delivery_type && <div className="flex justify-between gap-2"><span className="text-surface-400 shrink-0">Delivery</span><span className="text-surface-700 capitalize">{order.delivery_type}</span></div>}
                                {order.tracking_number && <div className="flex justify-between gap-2"><span className="text-surface-400 shrink-0">Tracking</span><span className="font-mono text-surface-700 text-right break-all">{order.tracking_number}</span></div>}
                            </div>
                        </div>

                        {/* Payment card */}
                        <div className="bg-white rounded-xl border border-line overflow-hidden">
                            <div className="px-4 py-2.5 border-b border-line bg-surface-50">
                                <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest">Payment</p>
                            </div>
                            <div className="px-4 py-3 space-y-2.5 text-xs">
                                <div className="flex justify-between gap-2">
                                    <span className="text-surface-400 shrink-0">Method</span>
                                    <span className="flex items-center gap-1.5 text-surface-700">
                                        <PaymentMethodIcon method={order.payment_method} className="w-3.5 h-3.5 text-surface-500" />
                                        {receiptPaymentMethod(order.payment_method).label}
                                    </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                    <span className="text-surface-400 shrink-0">Status</span>
                                    <span className={clsx("font-semibold px-2 py-0.5 rounded-full text-2xs",
                                        order.payment_status === "paid"    ? "bg-success-light text-success-dark" :
                                        order.payment_status === "deposit" || order.payment_status === "partial" ? "bg-warning-light text-warning-dark" :
                                        "bg-surface-100 text-surface-500")}>
                                        {order.payment_status === "deposit" ? "Deposit paid" : order.payment_status === "partial" ? "Partially paid" : order.payment_status === "paid" ? "Paid in full" : order.payment_status === "pending" ? "Pending" : (order.payment_status?.replace(/_/g, " ") || "Status unavailable")}
                                    </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                    <span className="text-surface-400 shrink-0">Currency</span>
                                    <span className="font-mono font-bold text-surface-700 flex items-center gap-1">{cc}{(order as any).is_international && <span className="text-info-600">🌐</span>}</span>
                                </div>
                                <BillCurrencyControl order={order} />
                                {(order as any).customer_country_code && (
                                    <div className="flex justify-between gap-2">
                                        <span className="text-surface-400 shrink-0">Country</span>
                                        <span className="text-surface-700 font-medium">{(order as any).customer_country_code}{(order as any).is_international && <span className="ml-1 text-2xs text-info-600">· International</span>}</span>
                                    </div>
                                )}
                            </div>
                            <div className="px-4 pb-4 pt-2 space-y-2 border-t border-surface-50">
                                {canChangeCurrency && (
                                    <button onClick={() => setShowCurrencyModal(true)}
                                        className="w-full text-xs py-2 rounded-lg border border-info-200 bg-info-50 text-info-700 hover:bg-info-100 font-medium transition-colors flex items-center justify-center gap-1.5">
                                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253M3 12a8.96 8.96 0 01.284-2.253"/></svg>
                                        Set Country / Currency
                                    </button>
                                )}
                                {canAddPayment && (
                                    <button onClick={() => setShowPaymentModal(true)}
                                        className="w-full text-xs py-2 rounded-lg border border-success/30 bg-success-light text-success-dark hover:bg-success/20 font-semibold transition-colors">
                                        + Record Payment
                                    </button>
                                )}
                                {paymentsClosedReason && (
                                    <p className="text-2xs text-surface-500 text-center">{paymentsClosedReason}</p>
                                )}
                                {canSetDeposit && outstanding > 0 && !order.deposit_amount && order.payment_status === "pending" && (
                                    <button onClick={() => setShowDepositModal(true)}
                                        className="w-full text-xs py-2 rounded-lg border border-brand-200 text-brand-600 bg-brand-50 hover:bg-brand-100 font-medium transition-colors">
                                        Set Deposit Terms
                                    </button>
                                )}
                                {canSetShippingFee && (
                                    <button onClick={() => setShowShippingModal(true)}
                                        className="w-full text-xs py-2 rounded-lg border border-surface-200 text-surface-600 hover:bg-surface-100 font-medium transition-colors">
                                        {order.shipping_amount > 0 ? `Shipping: ${order.shipping_method ?? ""} ${fmt(order.shipping_amount, cc)} · Edit` : "Add Shipping"}
                                    </button>
                                )}
                            </div>
                        </div>

                        {/* Order Status card */}
                        {canUpdateStatus && (
                            <div className="bg-white rounded-xl border border-line overflow-hidden">
                                <div className="px-4 py-2.5 border-b border-line bg-surface-50">
                                    <p className="text-2xs font-bold text-surface-500 uppercase tracking-widest">Order Status</p>
                                </div>
                                <div className="px-4 py-3.5">
                                    <div className="mb-3 flex items-center gap-2">
                                        <span className={clsx("w-2 h-2 rounded-full shrink-0",
                                            order.status === "completed"  ? "bg-success" :
                                            order.status === "shipped"    ? "bg-accent-500" :
                                            order.status === "confirmed"  ? "bg-info-500" :
                                            order.status === "processing" ? "bg-brand-500" :
                                            order.status === "pending"    ? "bg-warning" :
                                            order.status === "cancelled"  ? "bg-danger" : "bg-surface-400")} />
                                        <span className="text-xs font-semibold text-surface-900">{STATUS_FLOW[order.status]?.label ?? order.status}</span>
                                    </div>
                                    {STATUS_FLOW[order.status]?.description && (
                                        <p className="text-2xs text-surface-400 mb-3">{STATUS_FLOW[order.status]?.description}</p>
                                    )}
                                </div>
                            </div>
                        )}

                        </div></details>
                    </div>
                        </div>

                        {/* Production Orders — purple tinted band */}
                        {order.production_orders && order.production_orders.length > 0 && (() => {
                            const PROD_CFG: Record<string, {label:string; cls:string; dot:string}> = {
                                draft:       {label:"Draft",       cls:"bg-surface-100 text-surface-500",    dot:"bg-surface-400"},
                                pending:     {label:"Queued",      cls:"bg-info-50 text-info-700",           dot:"bg-info-500"},
                                in_progress: {label:"In Progress", cls:"bg-brand-50 text-brand-700",         dot:"bg-brand-500"},
                                qc_pending:  {label:"QC Check",    cls:"bg-accent-50 text-accent-700",       dot:"bg-accent-500"},
                                qc_passed:   {label:"QC Passed",   cls:"bg-success-light text-success-dark", dot:"bg-success"},
                                qc_failed:   {label:"QC Failed",   cls:"bg-danger-light text-danger",        dot:"bg-danger"},
                                completed:   {label:"Completed",   cls:"bg-success-light text-success-dark", dot:"bg-success"},
                                cancelled:   {label:"Cancelled",   cls:"bg-surface-100 text-surface-400",    dot:"bg-surface-300"},
                            };
                            return (
                                <div className="receipt-card receipt-production">
                                    <div className="flex items-center gap-2 mb-4">
                                        <div className="w-6 h-6 rounded-lg bg-accent-50 flex items-center justify-center">
                                            <svg className="w-3.5 h-3.5 text-accent-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18"/></svg>
                                        </div>
                                        <p className="text-xs font-bold text-surface-700 uppercase tracking-widest">Production Orders</p>
                                        <span className="text-2xs font-bold bg-accent-100 text-accent-700 px-1.5 py-0.5 rounded-full">{order.production_orders.length}</span>
                                    </div>
                                    <ProductionOrdersSection productionOrders={order.production_orders} PROD_CFG={PROD_CFG} />
                                </div>
                            );
                        })()}

                        {/* Payments — green tinted band */}
                        <div className="receipt-card receipt-payments">
                            <div className="flex items-center justify-between mb-4">
                                <div className="flex items-center gap-2">
                                    <div className="w-6 h-6 rounded-lg bg-success-light flex items-center justify-center">
                                        <svg className="w-3.5 h-3.5 text-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M2.25 8.25h19.5M2.25 9h19.5m-16.5 5.25h6m-6 2.25h3m-3.75 3h15a2.25 2.25 0 002.25-2.25V6.75A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25v10.5A2.25 2.25 0 004.5 19.5z"/></svg>
                                    </div>
                                    <p className="text-xs font-bold text-surface-700 uppercase tracking-widest">Payments</p>
                                </div>
                                {canAddPayment && (
                                    <button onClick={() => setShowPaymentModal(true)}
                                        className="inline-flex items-center gap-1 text-2xs bg-success-light text-success-dark border border-success/30 hover:bg-success/20 rounded-lg px-2.5 py-1 font-semibold transition-colors">
                                        + Record Payment
                                    </button>
                                )}
                                {paymentsClosedReason && (
                                    <p className="text-2xs text-surface-500 text-right max-w-xs">{paymentsClosedReason}</p>
                                )}
                            </div>
                            {lateUnrefunded.length > 0 && (
                                <div className="mb-4 rounded-xl border border-danger/30 bg-danger-light px-4 py-3 text-xs text-danger">
                                    <p className="font-semibold">Paid after cancel — refund needed</p>
                                    <p className="mt-0.5">
                                        {fmt(lateUnrefunded.reduce((s: number, p: any) => s + countedNet(p), 0), cc)}
                                        {" "}arrived after this order was {order.status}. The money is recorded and the order stays {order.status} — refund the customer.
                                    </p>
                                </div>
                            )}
                            {order.payments && order.payments.length > 0 ? (
                                <div className="receipt-payment-list rounded-xl border border-line overflow-visible">
                                    {(order.payments as ReceiptOrderPayment[]).filter(p => showDeleted || !p.removed_at).map(p => (
                                        <div key={p.id} className={clsx("receipt-payment-row", p.removed_at && "receipt-payment-row--deleted")}>
                                            <button type="button" className="receipt-payment-detail" onClick={() => setViewingPaymentId(p.id)} aria-label={`View payment details: ${receiptPaymentMethod(p.payment_method).label}, ${p.payment_number ?? p.id}, ${paymentRowAccessibleStatus(p)}, ${(p.refund_amount ?? 0) > 0 || p.status === "refunded" ? "original payment " : ""}${fmt(p.amount, p.currency_code ?? cc)}${(p.refund_amount ?? 0) > 0 ? `, refund recorded ${fmt(p.refund_amount, p.currency_code ?? cc)}` : ""}`}>
                                                <PaymentMethodIcon method={p.payment_method} className="w-4 h-4 text-success shrink-0" />
                                                <span className="receipt-payment-identity"><strong>{receiptPaymentMethod(p.payment_method).label}</strong><span>{p.payment_number ?? "—"}<span className="sm:hidden"> · {paymentRowStatus(p)}</span>{(p.refund_amount ?? 0) > 0 && " · Refund recorded"}</span></span>
                                                <span className="receipt-payment-status">{paymentRowStatus(p)}</span>
                                                {p.removed_at && <span className="receipt-payment-deleted" aria-hidden="true">Deleted</span>}
                                                <strong className="receipt-payment-value">{fmt(p.amount, p.currency_code ?? cc)}{((p.refund_amount ?? 0) > 0 || p.status === "refunded") && <span className="receipt-payment-original">Original payment</span>}</strong>
                                            </button>
                                            {((isSuperAdmin && (!p.removed_at || !["voided", "failed", "cancelled"].includes(p.status))) ||
                                                (canReverse && p.status === "paid" && !p.removed_at && (!p.requires_approval || p.approval_status === "approved"))) && (
                                                <details className="receipt-payment-menu">
                                                    <summary aria-label={`Actions for payment ${p.payment_number ?? p.id}`} title="Payment actions">⋮</summary>
                                                    <div className="receipt-payment-menu-content">
                                                        {isSuperAdmin && !["voided", "failed", "cancelled"].includes(p.status) && <button type="button" onClick={() => setCorrectingPayment(p)}>Correct details (owner)</button>}
                                                        {isSuperAdmin && !p.removed_at && <button type="button" onClick={() => setDeletingPayment(p)}>Delete (owner)</button>}
                                                        {canReverse && p.status === "paid" && !p.removed_at && (!p.requires_approval || p.approval_status === "approved") && <button type="button" onClick={() => setReversingPayment(p)}>{isSuperAdmin ? "Reverse — recorded by mistake (owner)" : "Request reversal — recorded by mistake"}</button>}
                                                    </div>
                                                </details>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div className="py-5 text-center border border-dashed border-line rounded-xl text-xs text-surface-500">
                                    No payments recorded yet
                                    {canAddPayment && <button onClick={() => setShowPaymentModal(true)} className="ml-2 text-brand-600 hover:underline font-semibold">Record first payment →</button>}
                                </div>
                            )}
                            {viewingPaymentId !== null && order.payments && (
                                <Modal open title="Payment details" onClose={() => setViewingPaymentId(null)}>
                                    <div className="p-4">
                                <div className="rounded-xl border border-line overflow-hidden">
                                    <div className="overflow-x-auto">
                                    {/* A phone stacks each payment (method · amount, then reference, then status);
                                        from sm up it is the table (owner, 2026-11-05: the amount sat off-screen). */}
                                    <table className="w-full text-xs sm:min-w-[560px]">
                                        <thead className="hidden sm:table-header-group">
                                            <tr className="bg-surface-50 border-b border-line">
                                                <th className="text-left px-4 py-2.5 font-semibold text-surface-500">Method</th>
                                                <th className="text-left px-4 py-2.5 font-semibold text-surface-500">Reference / Proof</th>
                                                <th className="text-left px-4 py-2.5 font-semibold text-surface-500 hidden sm:table-cell">Date</th>
                                                <th className="text-left px-4 py-2.5 font-semibold text-surface-500">Status</th>
                                                <th className="text-right px-4 py-2.5 font-semibold text-surface-500">Amount</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-line">
                                            {(order.payments as ReceiptOrderPayment[]).filter(p => p.id === viewingPaymentId && (showDeleted || !p.removed_at)).map(p => (
                                                <tr key={p.id} className={clsx("grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 px-4 py-3 sm:table-row sm:p-0 hover:bg-surface-50/50 transition-colors",
                                                    p.requires_approval && p.approval_status !== "approved" && !p.removed_at && "bg-amber-50/40",
                                                    p.removed_at && "opacity-60 line-through decoration-surface-300")}>
                                                    <td className="order-1 sm:order-none min-w-0 p-0 sm:px-4 sm:py-3 align-top">
                                                        <span className="receipt-payment-method flex items-center gap-1.5 font-medium text-surface-900">
                                                            <span className="w-6 h-6 rounded-lg bg-surface-100 flex items-center justify-center shrink-0">
                                                                <PaymentMethodIcon method={p.payment_method} className="w-3.5 h-3.5 text-surface-500" />
                                                            </span>
                                                            {receiptPaymentMethod(p.payment_method).label}
                                                        </span>
                                                    </td>
                                                    <td className="order-3 col-span-2 sm:order-none sm:col-span-1 p-0 sm:px-4 sm:py-3 align-top">
                                                        <p className="font-mono text-surface-500 text-2xs break-all">{p.payment_number ?? "-"}</p>
                                                        {p.provider_reference && <p className="text-surface-400 font-mono text-2xs break-all">{p.provider_reference}</p>}
                                                        {p.removed_at && (
                                                            <p className="mt-1 text-2xs font-medium text-danger no-underline" style={{ textDecoration: "none" }}>
                                                                Deleted {new Date(p.removed_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}: {p.removed_reason}
                                                            </p>
                                                        )}
                                                        {p.requires_approval && (
                                                            <span className={clsx("inline-flex items-center gap-1 text-2xs font-semibold px-2 py-0.5 rounded-full mt-1",
                                                                p.approval_status === "approved" ? "bg-success-light text-success-dark" :
                                                                p.approval_status === "rejected" ? "bg-danger-light text-danger" :
                                                                "bg-amber-100 text-amber-700")}>
                                                                {receiptApprovalLabel(p.approval_status)}
                                                            </span>
                                                        )}
                                                        {p.status !== "refunded" && p.approval_status !== "approved" && (
                                                            <div className="mt-1.5"><ProofUploadButton paymentId={p.id} onDone={refresh} /></div>
                                                        )}
                                                    </td>
                                                    <td className="order-5 col-span-2 sm:order-none sm:col-span-1 p-0 sm:px-4 sm:py-3 align-top text-surface-500">
                                                        <span className="sm:hidden font-medium">Date: </span>{p.paid_at ? new Date(p.paid_at).toLocaleString("en-KE", {dateStyle:"medium", timeStyle:"short"}) : "—"}
                                                    </td>
                                                    <td className="order-4 col-span-2 sm:order-none sm:col-span-1 p-0 sm:px-4 sm:py-3 align-top">
                                                        <span className={clsx("inline-flex items-center text-2xs font-semibold px-2 py-0.5 rounded-full",
                                                            p.status === "paid" && (!p.requires_approval || p.approval_status === "approved") ? "bg-success-light text-success-dark" :
                                                            p.requires_approval ? "bg-amber-100 text-amber-700" :
                                                            "bg-surface-100 text-surface-500")}>
                                                            {paymentRowStatus(p)}
                                                        </span>
                                                        {(p.refund_amount ?? 0) > 0 && <p className="text-2xs text-danger mt-0.5">-{fmt(p.refund_amount, p.currency_code ?? cc)} refunded</p>}
                                                        {p.received_after_cancel_at && (
                                                            <span className={clsx("mt-1 inline-flex items-center text-2xs font-semibold px-2 py-0.5 rounded-full",
                                                                isLateUnrefunded(p) ? "bg-danger-light text-danger" : "bg-surface-100 text-surface-500")}>
                                                                {isLateUnrefunded(p) ? "Paid after cancel — refund needed" : "Paid after cancel — refunded"}
                                                            </span>
                                                        )}
                                                        {p.status === "pending" && p.payment_method === "mpesa" && isAwaitingSafaricom(p) && (
                                                            <span className="mt-1 flex items-center gap-1 text-2xs font-semibold text-amber-700">
                                                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                                                                Waiting for Safaricom… ({mpesaVerification(p)?.receipt})
                                                            </span>
                                                        )}
                                                        {p.status === "pending" && p.payment_method === "mpesa" && !isAwaitingSafaricom(p)
                                                            && ["refused", "unmatched", "timed_out"].includes(mpesaVerification(p)?.state ?? "")
                                                            && mpesaVerification(p)?.message && (
                                                            <p className="mt-1 text-2xs text-danger max-w-[240px]">{mpesaVerification(p)?.message}</p>
                                                        )}
                                                        {p.status === "pending" && p.payment_method === "mpesa" && !isAwaitingSafaricom(p) && (
                                                            <button onClick={() => { setViewingPaymentId(null); setVerifyingPaymentId(p.id); }} className="mt-1 block text-2xs text-brand-600 hover:underline font-medium">Verify with Daraja →</button>
                                                        )}
                                                        {p.status === "pending" && (p.payment_method === "card_paystack" || p.payment_method === "paystack") && (
                                                            <button onClick={() => { setViewingPaymentId(null); setVerifyingPaystackPaymentId(p.id); setPaystackVerifyRef(""); }} className="mt-1 block text-2xs text-info-600 hover:underline font-medium">Verify with Paystack →</button>
                                                        )}
                                                    </td>
                                                    <td className="receipt-payment-amount order-2 sm:order-none min-w-0 p-0 sm:px-4 sm:py-3 align-top text-right font-bold text-surface-900 tabular-nums sm:whitespace-nowrap">
                                                        <span className="sr-only sm:hidden">Payment amount: </span>
                                                        {fmt(p.amount, p.currency_code ?? cc)}
                                                        {p.order_currency_code && (
                                                            <div className="text-2xs font-medium text-surface-500" title="Paid in its own currency; counts its share of the order in the order's currency">
                                                                counts {fmt(p.order_amount, p.order_currency_code)}
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                    </div>
                                </div>
                                    {!(order.payments as ReceiptOrderPayment[]).some(p => p.id === viewingPaymentId && (showDeleted || !p.removed_at)) && <p className="py-3 text-sm text-surface-600">This payment is no longer available. Close this window to continue.</p>}
                                    </div>
                                </Modal>
                            )}
                            <PendingChanges subjectType="order" subjectIds={[order.id]} className="mt-3" />
                            <OrderDocumentHistory orderId={order.id} version={order.updated_at} />
                            {reversingPayment && (
                                <ReversePaymentModal
                                    order={order}
                                    payment={reversingPayment}
                                    immediate={isSuperAdmin}
                                    onClose={() => setReversingPayment(null)}
                                    onDone={() => { setReversingPayment(null); refresh(); }}
                                />
                            )}
                            {(order.payments ?? []).some((p: any) => p.removed_at) && (
                                <button type="button" onClick={() => setShowDeleted((v) => !v)} className="mt-2 text-2xs font-medium text-surface-500 hover:text-surface-800 hover:underline">
                                    {showDeleted ? "Hide deleted payments" : `Show deleted (${(order.payments ?? []).filter((p: any) => p.removed_at).length})`}
                                </button>
                            )}
                            {deletingPayment && (
                                <DeletePaymentModal order={order} payment={deletingPayment}
                                    onClose={() => setDeletingPayment(null)}
                                    onDone={() => { setDeletingPayment(null); refresh(); }} />
                            )}
                            {correctingPayment && (
                                <CorrectPaymentModal
                                    orderId={order.id}
                                    payment={correctingPayment}
                                    currencies={Array.from(new Set([order.currency_code, "USD",
                                        countriesForPay?.data?.find((c) => c.code === (order as any).customer_country_code)?.sale_currency ?? null,
                                    ].filter((c): c is string => !!c)))}
                                    onClose={() => setCorrectingPayment(null)}
                                    onSaved={() => {
                                        setCorrectingPayment(null);
                                        refresh();
                                        qc.invalidateQueries({ queryKey: ["order-document-revisions", order.id] });
                                    }}
                                />
                            )}
                            {canSetDeposit && outstanding > 0 && !order.deposit_amount && order.payment_status === "pending" && (
                                <div className="mt-3 flex justify-end">
                                    <button onClick={() => setShowDepositModal(true)}
                                        className="text-2xs border border-brand-200 text-brand-600 bg-brand-50 hover:bg-brand-100 rounded-lg px-3 py-1.5 font-medium transition-colors">
                                        Set Deposit Terms
                                    </button>
                                </div>
                            )}
                        </div>

                        {/* Shipping & Tracking — blue tinted band */}
                        <div className="receipt-card receipt-shipping">
                            <div className="flex items-center gap-2 mb-4">
                                <div className="w-6 h-6 rounded-lg bg-info-50 flex items-center justify-center">
                                    <svg className="w-3.5 h-3.5 text-info-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12"/></svg>
                                </div>
                                <p className="text-xs font-bold text-surface-700 uppercase tracking-widest">Shipping & Tracking</p>
                            </div>
                            {hasPendingApproval ? (
                                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                                    <p className="font-semibold">Shipment on hold</p>
                                    <p className="mt-0.5">Shipment cannot be created until pending payments are approved.</p>
                                </div>
                            ) : !SHIPPABLE_STATUSES.includes(order.status) ? (
                                <div className="rounded-xl border border-surface-200 bg-surface-50 px-4 py-3 text-xs text-surface-500">
                                    <p className="font-semibold text-surface-700">Shipment not yet available</p>
                                    <p className="mt-0.5">
                                        {["pending","pending_payment"].includes(order.status) ? "Payment must be received before a shipment can be created."
                                        : order.status === "processing" ? "This order must reach Confirmed status before a shipment can be created."
                                        : ["completed","delivered"].includes(order.status) ? "This order has already been delivered or completed."
                                        : "This order must reach Confirmed status before a shipment can be created."}
                                    </p>
                                </div>
                            ) : (
                                <ShipmentSection orderId={order.id} orderStatus={order.status} />
                            )}
                        </div>

                        {/* Order History — subtle slate band */}
                        {order.status_history && order.status_history.length > 0 && (
                            <div className="receipt-card receipt-history">
                                <div className="flex items-center gap-2 mb-4">
                                    <div className="w-6 h-6 rounded-lg bg-surface-100 flex items-center justify-center">
                                        <svg className="w-3.5 h-3.5 text-surface-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
                                    </div>
                                    <p className="text-xs font-bold text-surface-700 uppercase tracking-widest">Order History</p>
                                    {order.status_history.length > 3 && (
                                        <button type="button" className="ml-auto text-2xs font-semibold text-brand-600 hover:underline"
                                            aria-expanded={showAllOrderHistory} onClick={() => setShowAllOrderHistory(value => !value)}>
                                            {showAllOrderHistory ? "Show less" : `View all (${order.status_history.length})`}
                                        </button>
                                    )}
                                </div>
                                <div className="receipt-history-list relative pl-5" tabIndex={showAllOrderHistory ? 0 : undefined} aria-label="Order status events">
                                    <div className="absolute left-[9px] top-2 bottom-2 w-px bg-surface-100" />
                                    <div className="space-y-4">
                                        {[...order.status_history].reverse().slice(0, showAllOrderHistory ? undefined : 3).map((h: OrderStatusHistory & { status?: string; created_by?: string }, i: number) => (
                                            <div key={h.id ?? i} className="flex items-start gap-4 relative">
                                                <div className={clsx("w-3.5 h-3.5 rounded-full border-2 shrink-0 mt-0.5 z-10 bg-white",
                                                    i === 0 ? "border-brand-500" : "border-surface-300")} />
                                                <div className="flex-1 min-w-0 -mt-0.5">
                                                    <div className="flex items-center gap-2 flex-wrap">
                                                        <span className="text-xs font-semibold text-surface-900">
                                                            {STATUS_FLOW[h.new_status ?? h.status]?.label ?? (h.new_status ?? h.status)}
                                                        </span>
                                                        {(h.changed_by_name ?? h.created_by) && <span className="text-2xs text-surface-400">by {h.changed_by_name ?? h.created_by}</span>}
                                                    </div>
                                                    {h.notes && <p className="text-2xs text-surface-500 mt-0.5">{h.notes}</p>}
                                                    <p className="text-2xs text-surface-500 mt-0.5">{new Date(h.created_at).toLocaleString("en-KE", {dateStyle:"medium",timeStyle:"short"})}</p>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        )}

                        {/* Notes */}
                        <div className="receipt-card receipt-notes">
                            <div className="flex items-center gap-2 mb-4">
                                <div className="w-6 h-6 rounded-lg bg-warning-light flex items-center justify-center">
                                    <svg className="w-3.5 h-3.5 text-warning-dark" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931zm0 0L19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10"/></svg>
                                </div>
                                <p className="text-xs font-bold text-surface-700 uppercase tracking-widest">Notes</p>
                            </div>
                            <div className="space-y-3">
                                {order.notes && (
                                    <div className="rounded-xl p-4 bg-warning-light border border-warning/20">
                                        <p className="text-xs font-semibold text-surface-900 flex items-center gap-2 mb-1.5">
                                            Staff Notes
                                            <span className="text-2xs font-semibold bg-warning text-white px-2 py-0.5 rounded-full">Internal</span>
                                        </p>
                                        <p className="text-xs text-surface-700 whitespace-pre-wrap">{order.notes}</p>
                                    </div>
                                )}
                                {order.customer_notes && (
                                    <div className="rounded-xl p-4 bg-surface-50 border border-line">
                                        <p className="text-xs font-semibold text-surface-900 mb-1.5">Customer Notes</p>
                                        <p className="text-xs text-surface-700 whitespace-pre-wrap">{order.customer_notes}</p>
                                    </div>
                                )}
                                {!order.notes && !order.customer_notes && <p className="text-xs text-surface-500 italic">No notes on this order.</p>}
                                {canEditOrder && (
                                <div className="space-y-2 pt-1 border-t border-line">
                                    <textarea value={noteText} onChange={e => setNoteText(e.target.value)}
                                        placeholder="Add a note…" rows={2} className="input resize-none text-xs w-full" />
                                    <div className="flex items-center justify-between">
                                        <label className="flex items-center gap-2 text-xs text-surface-500 cursor-pointer select-none">
                                            <input type="checkbox" checked={noteInternal} onChange={e => setNoteInternal(e.target.checked)} className="w-3.5 h-3.5 rounded border-surface-300" />
                                            Internal only
                                        </label>
                                        <button onClick={() => noteMutation.mutate()} disabled={!noteText.trim() || noteMutation.isPending} className="btn-primary btn-sm text-xs">
                                            {noteMutation.isPending ? "Saving…" : "Add Note"}
                                        </button>
                                    </div>
                                </div>
                                )}
                            </div>
                        </div>
                    </div>


                </div>
            </div>

            {/* Modals */}
            {showStatusModal && statusTarget && <StatusUpdateModal order={order} targetStatus={statusTarget} onClose={() => setShowStatusModal(false)} onUpdated={refresh} />}
            {currencyCheck && (
                <Modal open title="Check the currency before sending" onClose={() => setCurrencyCheck(null)}>
                    <div className="space-y-4 p-5 text-sm">
                        <p className="text-surface-700">{currencyCheck.message}</p>
                        <button onClick={switchAndGetLink} disabled={paymentLinkLoading} className="btn-primary w-full">
                            {paymentLinkLoading ? <Spinner size="xs" /> : null}
                            Switch to {currencyCheck.suggested} and get the link
                        </button>
                        <p className="text-2xs text-surface-500">
                            Prices come from the {currencyCheck.suggested} price list, or are converted at the customer rate. Check the new total before you send it.
                        </p>
                        <div className="border-t border-line pt-4 space-y-2">
                            <label className="block text-xs font-semibold text-surface-700">Or keep {order.currency_code} on purpose</label>
                            <textarea rows={2} className="input w-full text-sm" value={keepReason} onChange={e => setKeepReason(e.target.value)}
                                placeholder="Why? For example: her sister in Nairobi is paying by M-Pesa." maxLength={300} />
                            <button onClick={() => handleGetPaymentLink(keepReason.trim())} disabled={paymentLinkLoading || keepReason.trim().length < 5} className="btn-secondary w-full">
                                Keep {order.currency_code} and get the link
                            </button>
                            <p className="text-2xs text-surface-500">The reason goes in the order's audit trail, and you won't be asked again for this order.</p>
                        </div>
                    </div>
                </Modal>
            )}
            {showVoidModal     && <VoidOrderModal      order={order} onClose={() => setShowVoidModal(false)}     onDone={refresh}    />}
            {showRefundModal   && <RefundModal          order={order} onClose={() => setShowRefundModal(false)}   onDone={refresh}    />}
            {showPaymentModal  && <AddPaymentModal      order={order} onClose={() => setShowPaymentModal(false)}  onDone={refresh}    />}
            {showCustomerModal && <AttachCustomerModal  order={order} onClose={() => setShowCustomerModal(false)} onDone={refresh}    />}
            {productionItem && <RaiseProductionModal order={order} item={productionItem} onClose={() => setProductionItem(null)} onDone={refresh} />}

            {showAddItem && (
                <AddItemModal
                    currency={cc}
                    onClose={() => setShowAddItem(false)}
                    onAdd={(line) => setItemsDraft(d => [...(d ?? beginDraft()), line])}
                />
            )}

            {/* The server refused until a human acknowledges the consequence.
                Re-sent verbatim with the flag it asked for — the confirmation is
                an acknowledgement, not a different request. */}
            {itemsConfirm && (
                <Modal open title="Confirm this change" onClose={() => setItemsConfirm(null)} size="md">
                    <div className="space-y-3">
                        <div className="rounded-lg border border-warning bg-warning-light px-3 py-2.5 text-xs text-warning-dark">
                            {itemsConfirm.message}
                        </div>
                        <p className="text-2xs text-surface-500">
                            The order total will be recalculated and the payment status re-derived from what has
                            actually been collected. Recorded payments are never altered — if the new total falls
                            below what was paid, the difference is flagged as a refund due.
                        </p>
                        {(itemsConfirm.reason === "confirm_paid_change" || itemsConfirm.reason === "reason_required") && (
                            <div>
                                <label className="label">Reason for the correction</label>
                                <textarea
                                    value={itemsReason}
                                    onChange={e => setItemsReason(e.target.value)}
                                    rows={2}
                                    placeholder="Why is a paid order changing?"
                                    className="input resize-none"
                                />
                                <p className="text-2xs text-surface-500 mt-1">
                                    This order has been paid for, so the change is kept as a correction: what it was,
                                    what it became, who changed it and why.
                                </p>
                            </div>
                        )}
                    </div>
                    <div className="flex justify-end gap-2 mt-5 pt-4 border-t border-line">
                        <button onClick={() => setItemsConfirm(null)} className="btn-secondary btn-sm">Cancel</button>
                        <button
                            disabled={
                                updateItemsMutation.isPending
                                || ((itemsConfirm.reason === "confirm_paid_change" || itemsConfirm.reason === "reason_required")
                                    && !itemsReason.trim())
                            }
                            onClick={() => {
                                const next = {
                                    paid:    itemsConfirmed.paid    || itemsConfirm.reason === "confirm_paid_change"
                                        || itemsConfirm.reason === "reason_required",
                                    shipped: itemsConfirmed.shipped || itemsConfirm.reason === "confirm_shipped_change",
                                };
                                setItemsConfirmed(next);
                                setItemsConfirm(null);
                                updateItemsMutation.mutate(next);
                            }}
                            className="btn-primary btn-sm disabled:opacity-40"
                        >
                            {updateItemsMutation.isPending ? "Updating…" : "Yes, update the order"}
                        </button>
                    </div>
                </Modal>
            )}
            {showAuditLog      && <OrderAuditLog        orderId={order.id}                                        onClose={() => setShowAuditLog(false)} />}
            {showReceiptModal  && <ReceiptModal         order={order} onClose={() => setShowReceiptModal(false)}                      />}
            {readyPdf && (
                <Modal open title={`${docLabel} ready`} onClose={() => setReadyPdf(null)} size="sm">
                    <p className="text-sm text-surface-600">{readyPdf.name} is ready to send.</p>
                    <div className="flex gap-2 mt-4">
                        <button className="btn-secondary flex-1" onClick={() => { saveFile(readyPdf); setReadyPdf(null); }}>Download</button>
                        <button className="btn-primary flex-1" onClick={async () => { await sharePdfFile(readyPdf); setReadyPdf(null); }}>Send PDF</button>
                    </div>
                </Modal>
            )}
            {showShippingModal && <SetShippingFeeModal  order={order} onClose={() => setShowShippingModal(false)} onDone={refresh}    />}
            {showDepositModal  && <SetDepositModal      order={order} onClose={() => setShowDepositModal(false)}  onDone={refresh}    />}

            {paymentLink && (
                <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 w-full max-w-lg px-4">
                    <div className="bg-surface-900 text-white rounded-2xl shadow-xl px-5 py-4 flex items-start gap-3">
                        <svg className="w-5 h-5 text-brand-400 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" /></svg>
                        <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-white mb-1">Payment link copied to clipboard</p>
                            <p className="text-2xs text-surface-500 font-mono truncate">{paymentLink}</p>
                        </div>
                        <button onClick={() => setPaymentLink(null)} className="text-surface-400 hover:text-white transition-colors ml-2 shrink-0" aria-label="Close">
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                        </button>
                    </div>
                </div>
            )}

            {verifyingPaymentId !== null && (
                <Modal open title="Verify M-Pesa Payment" onClose={() => { setVerifyingPaymentId(null); setMpesaCode(""); }}>
                    <div className="p-5 space-y-4">
                        <p className="text-sm text-surface-600">Enter the M-Pesa receipt code (e.g. <span className="font-mono">QJL3ABC7DE</span>) shown on the customer's phone.</p>
                        <div>
                            <label className="block text-xs font-semibold text-surface-700 mb-1">M-Pesa Receipt Code <span className="text-surface-400 font-normal">(leave blank to query by checkout request)</span></label>
                            <input className="input font-mono uppercase tracking-widest" placeholder="e.g. QJL3ABC7DE" value={mpesaCode} onChange={e => setMpesaCode(e.target.value.toUpperCase())} maxLength={12} autoFocus />
                        </div>
                        <div className="flex justify-end gap-2 pt-2">
                            <button onClick={() => { setVerifyingPaymentId(null); setMpesaCode(""); }} className="btn-secondary btn-sm">Cancel</button>
                            <button onClick={() => verifyMpesaMutation.mutate({ paymentId: verifyingPaymentId!, code: mpesaCode })} disabled={verifyMpesaMutation.isPending} className="btn-primary btn-sm">
                                {verifyMpesaMutation.isPending && <Spinner size="xs" className="border-white/30 border-t-white" />}
                                Verify with Daraja
                            </button>
                        </div>
                    </div>
                </Modal>
            )}

            {verifyingPaystackPaymentId !== null && (
                <Modal open title="Verify Paystack Payment" onClose={() => { setVerifyingPaystackPaymentId(null); setPaystackVerifyRef(""); }}>
                    <div className="p-5 space-y-4">
                        <p className="text-sm text-surface-600">Enter the Paystack reference code from the Paystack dashboard or the customer's confirmation email.</p>
                        <div className="bg-info-50 border border-info-100 rounded-xl px-3 py-2.5 text-xs text-info-700">
                            Find the reference in: <strong>Paystack Dashboard → Transactions</strong>. It looks like <span className="font-mono">POS-260601-XXXXX-0000000000</span>.
                        </div>
                        <div>
                            <label className="block text-xs font-semibold text-surface-700 mb-1">Paystack Reference <span className="text-danger">*</span></label>
                            <input className="input font-mono tracking-wide" placeholder="e.g. POS-260601-LQCPP-1780857668" value={paystackVerifyRef} onChange={e => setPaystackVerifyRef(e.target.value.trim())} autoFocus />
                        </div>
                        <div className="flex justify-end gap-2 pt-2">
                            <button onClick={() => { setVerifyingPaystackPaymentId(null); setPaystackVerifyRef(""); }} className="btn-secondary btn-sm">Cancel</button>
                            <button onClick={() => verifyPaystackMutation.mutate({ paymentId: verifyingPaystackPaymentId!, reference: paystackVerifyRef })} disabled={verifyPaystackMutation.isPending || !paystackVerifyRef.trim()} className="btn-primary btn-sm">
                                {verifyPaystackMutation.isPending && <Spinner size="xs" className="border-white/30 border-t-white" />}
                                Verify with Paystack
                            </button>
                        </div>
                    </div>
                </Modal>
            )}

            {showCurrencyModal && <ChangeCurrencyModal order={order} onClose={() => setShowCurrencyModal(false)} onDone={refresh} />}

            {/* Every change to this order, who made it and when (super admins) */}
            <RecordHistory type="order" id={order?.id} />
        </div>
    );
}
