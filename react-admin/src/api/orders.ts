import { get, post, put, patch, del } from "./client";
import type { Proposal } from "@/api/proposals";

/** A shipping method as the order editor's picker sees it (active only). */
export interface OrderShippingMethod {
    id: number;
    name: string;
    description?: string | null;
    delivery_time?: string | null;
    cost_type: "flat_rate" | "free" | "percentage";
    /** The configured KES figure (a percent for percentage methods). */
    flat_rate: number;
    /** The fee in the order's currency, priced by the server; null when no pricing rate. */
    fee?: number | null;
    fee_currency?: string;
    min_order_amount?: number | null;
    zone_name?: string | null;
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type OrderChannel = "online" | "pos";
export type OrderStatus =
    | "pending"
    | "pending_payment"
    | "paid"
    | "processing"
    | "confirmed"
    | "shipped"
    | "delivered"
    | "completed"
    | "cancelled"
    | "refunded"
    | "voided";

// Phase 2: 'deposit' added alongside existing values
export type PaymentStatus =
    | "pending"
    | "deposit"
    | "partial"
    | "paid"
    | "partially_refunded"
    | "refunded"
    | "failed";

export interface OrderItem {
    /** Can this line actually be MADE? Gates the MTO action. */
    is_producible?: boolean;
    id: number;
    variant_id: number;
    product_name: string;
    variant_name: string;
    sku: string;
    quantity: number;
    unit_price: number;
    /** Original catalogue price before any manual adjustment. Null = no override was made. */
    original_price?: number | null;
    /** True when a cashier/admin manually overrode the unit price above the catalogue price. */
    price_adjusted?: boolean;
    discount_amount: number;
    tax_amount: number;
    /** Effective tax rate as a percentage for this line (e.g. 16.0). 0 = exempt. */
    tax_rate?: number;
    /** Human-readable tax category label(s) for receipt/invoice display. */
    tax_name?: string | null;
    subtotal: number;
    /** The stored line amount (order_items.total_price) — what the list row prints. */
    total_price?: number | string | null;
    image_url?: string | null;
}

/**
 * How the order list row describes money (GET /admin/orders only): ONE state,
 * the method(s) that paid, and when. Display only — never summed. `state` is
 * null for a voided/cancelled order that holds no settled money.
 */
export type OrderListPaymentState =
    | "paid"
    | "partial"
    | "unpaid"
    | "awaiting_approval"
    | "refunded"
    | "partially_refunded"
    | "failed";

export interface OrderListPaymentSummary {
    state: OrderListPaymentState | null;
    methods: { code: string; name: string; amount: number; currency_code: string }[];
    /** Latest settled payment's paid_at (ISO, UTC); null when nothing is settled. */
    paid_at: string | null;
}

export interface OrderPayment {
    id: number;
    payment_number?: string;
    payment_method: string;
    amount: number;
    currency_code: string;
    status: string;
    provider_reference?: string | null;
    tax_inclusive: boolean;
    tax_amount_collected?: number | null;
    paid_at?: string | null;
    created_at: string;
    // International payment approval
    requires_approval?: boolean;
    approval_status?: "pending_review" | "approved" | "rejected" | null;
    // Refund
    refund_amount?: number | null;
    // Gateway detail; mpesa_verification = a receipt check Safaricom is answering
    provider_response?: Record<string, any> | null;
}

export interface OrderStatusHistory {
    id: number;
    old_status: string;
    new_status: string;
    changed_by_name: string;
    changed_by_avatar_url?: string | null;
    notes?: string | null;
    created_at: string;
}

export interface OrderNote {
    id: number;
    note: string;
    is_internal: boolean;
    user_name: string;
    created_at: string;
}

export interface ShippingAddress {
    name: string;
    address_line_1: string;
    address_line_2?: string;
    city: string;
    state?: string;
    country: string;
    postal_code?: string;
    phone: string;
}

export interface Order {
    id: number;
    order_number: string;
    order_type: OrderChannel;
    /** Staff queue: till | web | chat | quoted. Null on rows older than the buckets. */
    sales_bucket?: "till" | "web" | "chat" | "quoted" | null;
    /** Where the customer came from (whatsapp/messenger/instagram/website/walk_in). */
    source_channel?: string | null;
    /** Set when this order was born from a quotation. */
    quotation_number?: string | null;
    channel?: OrderChannel;
    /** The INVOICE document this order bills, if it came from a quotation. */
    invoice_document?: { id: number; number: string; documentable_id: number } | null;
    status: string;
    payment_status: PaymentStatus;
    payment_method: string;
    currency_code: string;
    currency?: string;
    subtotal: number;
    discount_amount: number;
    tax_amount: number;
    /** True when prices already include tax (affects receipt display) */
    prices_include_tax: boolean;
    /** Per-rate tax breakdown for display - [{rate: 16.0, amount: 480.00}, ...] */
    tax_breakdown?: { rate: number; amount: number }[];
    shipping_amount: number;
    /** Resolved shipping method name (from shipping_methods table) */
    shipping_method?: string | null;
    /** True when staff manually overrode the shipping fee */
    shipping_fee_overridden: boolean;
    shipping_fee_note?: string | null;
    total_amount: number;
    total?: number;
    /** When dispatch (hand-over) was authorized, and by whom. */
    dispatched_at?: string | null;
    dispatched_by?: number | null;
    /** Minimum deposit amount set by staff */
    deposit_amount?: number | null;
    /** Date by which the balance must be paid */
    balance_due_date?: string | null;
    /** ISO-2 country code snapshotted at order creation */
    customer_country_code?: string | null;
    /** True when this order is from an international (non-KE) customer */
    is_international?: boolean;
    /** HMAC payment token - used to construct the public /pay/:token URL */
    payment_token?: string | null;
    /** Expiry for the payment token */
    payment_token_expires_at?: string | null;
    customer_id?: number | null;
    /** The customer record's number (CUST-…), list rows only; null for walk-ins. */
    customer_number?: string | null;
    /** List rows only — see OrderListPaymentSummary. */
    payment_summary?: OrderListPaymentSummary;
    customer_name?: string | null;
    customer_email?: string | null;
    customer_phone?: string | null;
    user_id?: number | null;
    outlet_id?: number | null;
    outlet_name?: string | null;
    cashier_name?: string | null;
    tracking_number?: string | null;
    delivery_type?: string | null;
    notes?: string | null;
    customer_notes?: string | null;
    items: OrderItem[];
    payments?: OrderPayment[];
    status_history?: OrderStatusHistory[];
    order_notes?: OrderNote[];
    shipping_address?: ShippingAddress | null;
    /** Linked production orders (present when this is a make-to-order sale) */
    production_orders?: {
        id: number;
        order_number: string;
        product_name: string;
        quantity: number;
        status: string;
        priority: string;
        due_date?: string | null;
        is_customer_order: boolean;
    }[];
    created_at: string;
    updated_at: string;
}

export interface OrderSummaryStats {
    total_orders: number;
    total_revenue: number;
    pending_count: number;
    processing_count: number;
    today_orders: number;
    today_revenue: number;
    avg_order_value: number;
    cancelled_count: number;
}

export interface OrderFilters {
    search?: string;
    status?: string;
    channel?: string;
    /** Sales channel split for the Sales nav: "pos" | "online" | "whatsapp". */
    sales_channel?: string;
    outlet_id?: number | string;
    start_date?: string;
    end_date?: string;
    sort_by?: string;
    sort_order?: "asc" | "desc";
    per_page?: number | string;
    page?: number | string;
}

// ── API ───────────────────────────────────────────────────────────────────────


// ── Pending queue (the unconfirmed-order worklist) ───────────────────────────

export interface PendingQueueRow {
    id: number;
    order_number: string;
    customer_first_name: string | null;
    customer_last_name: string | null;
    customer_phone: string | null;
    customer_email: string | null;
    currency_code: string;
    total_amount: string | number;
    created_at: string;
    updated_at: string;
    source: string | null;
    days_pending: number;
    /** Null when the currency has no reporting rate — listed, never summed. */
    kes_value: string | number | null;
    possible_duplicate: boolean;
}

export interface PendingQueueSummary {
    total_count: number;
    total_kes: number;
    fresh_count: number;
    aging_count: number;
    stale_count: number;
    excluded_currencies: { code: string; n: number; amount: string | number }[];
}

export interface OrderBilling {
    customer_first_name: string | null;
    customer_last_name: string | null;
    customer_email: string | null;
    customer_phone: string | null;
}

export interface OrderActorProfile {
    kind: "neema" | "person" | "system";
    avatar_url: string | null;
}

export interface OrderWorkspace {
    billing: OrderBilling;
    billing_revision: number;
    billing_phone_country: string | null;
    can_edit_billing: boolean;
    last_served_by: string | null;
    last_served_at?: string | null;
    last_served_actor?: OrderActorProfile;
    activity: Array<{
        id: number; actor: string | null; summary: string; created_at: string;
        event?: string; actor_profile?: OrderActorProfile;
    }>;
    purchases: {
        data: Array<{
            id: number; number: string; created_at: string; amount: number | string; currency: string; can_open: boolean;
            items: Array<{ name: string; quantity: number }>; more_items: number;
        }>;
        total: number;
        last_page: number;
    } | null;
}

export const ordersApi = {
    workspace: (id: number, page: number) => get<OrderWorkspace>(`/v1/admin/orders/${id}/workspace`, { params: { purchase_page: page } }),
    correctBilling: (id: number, body: OrderBilling & { revision: number; reason: string }) =>
        patch<{ message: string }>(`/v1/admin/orders/${id}/customer-details`, body),
    /** The unconfirmed-order worklist, sorted by value x age. */
    pendingQueue: (params?: { search?: string; start_date?: string; end_date?: string }) =>
        get<{ summary: PendingQueueSummary; matches: { total_count: number; shown_count: number; limit: number }; rows: PendingQueueRow[] }>(
            "/v1/admin/orders/pending-queue", { params }),

    // The endpoint returns Laravel's paginator as-is: total / current_page /
    // last_page / per_page sit at the TOP level, beside `data`, not under a
    // `meta` key. Reading `res.meta` alone gave undefined, so these four pages
    // never showed their count or a pager — only the first page of rows was
    // ever reachable. Normalised here, accepting either shape.
    list: async (params?: OrderFilters) => {
        type Meta = { total: number; current_page: number; last_page: number; per_page: number };
        const res = await get<{
            data: Order[];
            meta?: Meta;
            stats?: OrderSummaryStats;
        } & Partial<Meta>>("/v1/admin/orders", { params: params as Record<string, string> });
        const meta: Meta | undefined = res.meta
            ?? (typeof res.total === "number" && typeof res.last_page === "number"
                ? {
                    total: res.total,
                    current_page: Number(res.current_page ?? 1),
                    last_page: res.last_page,
                    per_page: Number(res.per_page ?? res.data.length),
                }
                : undefined);
        return { data: res.data, meta, stats: res.stats };
    },

    get: (id: number) =>
        get<{ order: Order }>(`/v1/admin/orders/${id}`),

    /** Authorize dispatch (hand-over) of a paid POS sale. */
    authorizeDispatch: (id: number) =>
        post<{ message: string; order: any }>(`/v1/admin/pos/sales/${id}/dispatch`, {}),

    updateStatus: (
        id: number,
        data: { status: OrderStatus; tracking_number?: string; notes?: string },
    ) =>
        put<{ message: string; order: Order }>(`/v1/admin/orders/${id}/status`, data),

    addNote: (id: number, data: { note: string; is_internal: boolean }) =>
        post<{ message: string }>(`/v1/admin/orders/${id}/notes`, data),

    /** Attach or update the customer on an order (pending/processing/confirmed only) */
    attachCustomer: (id: number, data: {
        customer_id?:  number;
        first_name?:   string;
        last_name?:    string;
        email?:        string;
        phone?:        string;
        new_customer?: boolean | {
            first_name: string;
            last_name?:  string;
            phone:       string;
            email?:      string;
            company?:    string;
        };
    }) =>
        post<{ message: string; order: Record<string, any> }>(
            `/v1/admin/orders/${id}/attach-customer`, data
        ),

    /** Fetch the full audit trail for a single order */
    auditLog: (id: number, params?: { per_page?: number; page?: number }) =>
        get<{
            data: Array<{
                id:          number;
                action:      string;
                description: string | null;
                properties:  Record<string, any>;
                ip_address:  string | null;
                created_at:  string;
                actor_name:  string;
                actor_email: string | null;
                actor_id:    number | null;
            }>;
            total: number;
            current_page: number;
            last_page: number;
        }>(`/v1/admin/orders/${id}/audit-log`, { params: params as any }),

    /**
     * Void an order - admin-initiated cancellation for pending/processing/confirmed orders.
     * Restocks inventory and voids pending payments.
     * Use for test orders, duplicates, or fraud. Use 'refund' for completed orders.
     */
    voidOrder: (id: number, reason: string) =>
        post<{ message: string; order: Order }>(`/v1/admin/orders/${id}/void`, { reason }),

    refund: (id: number, data: { amount: number; reason: string; refund_shipping?: boolean }) =>
        post<{ message: string }>(`/v1/admin/orders/${id}/refund`, data),

    resendConfirmation: (id: number) =>
        post<{ message: string }>(`/v1/admin/orders/${id}/resend-confirmation`),

    generateInvoice: (id: number) =>
        post<{ message: string; invoice_url: string }>(`/v1/admin/orders/${id}/invoice`),

    /** Record a payment - supports deposit/partial/full, tax-inclusive toggle */
    addPayment: (
        id: number,
        data: {
            method: string;
            amount: number;
            reference?: string;
            phone?: string;
            tax_inclusive?: boolean;
            notes?: string;
            /** For "other" method - human-readable name e.g. "Cheque", "Wire Transfer" */
            custom_method_name?: string;
        },
    ) =>
        post<{
            message: string;
            payment: OrderPayment;
            total_paid: number;
            outstanding: number;
            payment_status: PaymentStatus;
        }>(
            `/v1/admin/orders/${id}/payments`,
            data,
        ),

    /**
     * A payment recorded or approved by mistake, undone. The super admin
     * executes it at once (200); anyone with payments.void/request_void raises
     * the request finance signs (202). Nothing is deleted: the payment is
     * voided with the reason, stock and the receipt follow, and the automatic
     * status advance is returned when restore_status is on. paymentId null =
     * every settled payment on the order.
     */
    reversePayment: (
        orderId: number,
        paymentId: number | null,
        data: { reason: string; restore_status?: boolean },
    ) =>
        post<{
            message: string;
            reversals?: { payment_id: number; payment_status: string; order_status: string; status_restored: boolean; stock_returned: boolean; receipt_voided: boolean }[];
            approvals?: unknown[];
            payment_status?: PaymentStatus;
            status?: OrderStatus;
            total_paid?: number;
            outstanding?: number;
        }>(
            paymentId === null
                ? `/v1/admin/orders/${orderId}/payments/reverse`
                : `/v1/admin/orders/${orderId}/payments/${paymentId}/reverse`,
            data,
        ),

    /**
     * Active shipping methods for the Set Shipping picker. Gated by
     * orders.set_shipping_fee — NOT the Setup endpoint /v1/admin/shipping/methods
     * (settings.view), which is what used to hand Setup to every outlet manager.
     */
    shippingMethods: (currency?: string) =>
        get<{ data: OrderShippingMethod[] }>("/v1/admin/orders/shipping-methods", currency ? { params: { currency } } : undefined),

    /** Manually set or update the shipping fee before payment */
    setShippingFee: (
        id: number,
        data: { amount: number; note?: string; shipping_method_id?: number | null },
    ) =>
        patch<{
            message: string;
            shipping_amount: number;
            shipping_method: string | null;
            total_amount: number;
            amount_paid: number;
            balance: number;
            payment_status: string;
            overpaid: number;
        }>(
            `/v1/admin/orders/${id}/shipping-fee`,
            data,
        ),

    /** Configure deposit terms on an order */
    setDeposit: (
        id: number,
        data: { deposit_amount: number; balance_due_date?: string },
    ) =>
        // Phase 3C: credit past the maker's band (KES 20,000) waits for finance.
        post<{ message: string; deposit_amount: number; balance_due_date: string | null; proposal?: Proposal | null }>(
            `/v1/admin/orders/${id}/set-deposit`,
            data,
        ),

    /**
     * Adjust the unit price of a single order item upwards.
     * Only allowed when the order has no payments recorded yet (payment_status = 'pending').
     * Records original_price for audit/reporting and sets price_adjusted = true.
     */
    adjustItemPrice: (orderId: number, itemId: number, newPrice: number) =>
        patch<{
            message: string;
            item: OrderItem;
            order_total: number;
            order_subtotal: number;
        }>(`/v1/admin/orders/${orderId}/items/${itemId}/price`, { unit_price: newPrice }),

    /**
     * Replace the order's whole line set in one atomic server-side operation.
     *
     * Send the lines you want to END UP with: existing lines by `id` (with the
     * quantity / price / discount you want them to have), new lines without an
     * `id`, and simply omit anything you are removing. Anything downstream of a
     * line — subtotal, tax, total, payment status, stock, COGS — is recomputed
     * by the server; nothing here sends a total, and the response is the only
     * source of truth for what the figures became.
     *
     * A 422 carries a `reason`: `confirm_paid_change` / `confirm_shipped_change`
     * mean "re-send with the matching flag"; anything else is a hard refusal.
     */
    updateItems: (
        id: number,
        data: {
            items: {
                id?:                 number;
                product_id?:         number;
                product_variant_id?: number | null;
                quantity:            number;
                unit_price?:         number;
                discount_amount?:    number;
            }[];
            reason?:                 string;
            /** The order-level discount; left out, it stays as booked. */
            order_discount?:         number;
            confirm_paid_change?:    boolean;
            confirm_shipped_change?: boolean;
        },
    ) =>
        put<{
            message:          string;
            subtotal:         number;
            discount_amount:  number;
            discount_clamped: boolean;
            tax_amount:       number;
            shipping_amount:  number;
            total_amount:     number;
            amount_paid:      number;
            balance:          number;
            /** > 0 means the customer has paid more than the order is now worth. */
            overpaid:         number;
            previous_payment_status: PaymentStatus;
            payment_status:   PaymentStatus;
            stock_mode:       "committed" | "reserved" | "none";
            added:            number;
            updated:          number;
            removed:          number;
            order:            Order | null;
        }>(`/v1/admin/orders/${id}/items`, data),

    /** Raise a Made-to-Order production order for one line + capture its details. */
    raiseItemProduction: (orderId: number, itemId: number, data: {
        measurements?: Record<string, string>;
        color?: string;
        notes?: string;
        due_date?: string;
        /** Where each material comes from: store, to buy, or a split. */
        materials?: { material_id: number; from_store: number; to_buy: number }[];
    }) =>
        post<{ message: string; production_order_id: number; production_order_number: string; materials_status?: string }>(
            `/v1/admin/orders/${orderId}/items/${itemId}/production`, data),

    /** What a line needs from the bill of materials, and what is free in store. No supplier, no price. */
    productionMaterials: (orderId: number, itemId: number) =>
        get<{ has_bom: boolean; materials: { material_id: number; name: string; unit: string | null; required: number; free: number }[] }>(
            `/v1/admin/orders/${orderId}/items/${itemId}/production-materials`),

    exportCsv: (params?: OrderFilters) =>
        get<Blob>("/v1/admin/orders/export", {
            params: params as Record<string, string>,
            responseType: "blob",
        }),

    /**
     * Phase 4 - Generate (or refresh) the public payment link for an order.
     * The server mints an HMAC token valid for 72 hours and returns the full URL.
     */
    /** keep: a reason to keep a foreign customer's order in KES on purpose (logged). */
    getPaymentLink: (id: number, keep?: string) =>
        get<{ payment_url: string; url: string; expires_at: string }>(
            `/v1/admin/orders/${id}/payment-link`,
            keep ? { params: { keep_currency: 1, reason: keep } } : undefined,
        ),

    /**
     * Phase 4 - Trigger a Daraja STK query or Transaction Status check for a
     * specific M-Pesa payment record attached to this order.
     * Pass the M-Pesa receipt code if querying an offline payment.
     */
    verifyMpesa: (orderId: number, paymentId: number, transactionCode?: string) =>
        // 200 = confirmed and paid; 202 (pending: true) = Safaricom asked, the
        // payment updates when they answer.
        post<{ message: string; payment_status: string; payment: OrderPayment; pending?: boolean }>(
            `/v1/admin/orders/${orderId}/payments/${paymentId}/verify-mpesa`,
            transactionCode ? { transaction_code: transactionCode } : {},
        ),

    /**
     * Verify a Paystack payment directly via the Paystack API using its
     * reference code — no webhook required.
     */
    verifyPaystack: (orderId: number, paymentId: number, reference: string) =>
        post<{ message: string; payment_status: string; payment: OrderPayment }>(
            `/v1/admin/orders/${orderId}/payments/${paymentId}/verify-paystack`,
            { reference },
        ),

    /**
     * Phase 4 - Enforce currency from the country selected at order creation.
     */
    /** request: bill in a currency the customer asked for instead of their country's, with a reason. */
    updateCurrency: (id: number, countryCode: string, request?: { currency_code: string; reason: string }) =>
        post<{ currency_code: string; changed: boolean }>(
            `/v1/admin/orders/${id}/update-currency`,
            { country_code: countryCode, ...(request ?? {}) },
        ),
};
