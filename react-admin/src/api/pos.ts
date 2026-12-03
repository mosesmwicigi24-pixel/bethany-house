import { get, post, patch } from "./client";

// ── Types ─────────────────────────────────────────────────────────────────────

/** Why a contact is being revealed — the server accepts only these. */
export type RevealReason = "payment_follow_up" | "delivery" | "customer_callback" | "order_issue";

export const REVEAL_REASONS: { value: RevealReason; label: string }[] = [
    { value: "payment_follow_up", label: "Payment follow-up" },
    { value: "delivery",          label: "Delivery" },
    { value: "customer_callback", label: "Calling the customer back" },
    { value: "order_issue",       label: "A problem with the order" },
];

export interface PosOutlet {
    id: number;
    name: string;
    code: string;
    address: string;
    city: string;
    phone?: string | null;
    currency_code: string;
}

export type Outlet = PosOutlet;

export interface PosVariant {
    id: number | null;  // null for simple products (synthetic variant)
    sku: string;
    variant_name: string;
    attributes: Record<string, string>;
    /** Price in `currency`. Null when the hub holds no price the shop can charge in it. */
    price: number | null;
    sale_price?: number | null;
    /**
     * The hub has neither a price row in `currency` nor a rate to convert one.
     * Quoting the base-currency figure under this label would overcharge by the
     * whole exchange rate, so the item is unsellable until the shop sets a price.
     */
    price_unavailable?: boolean;
    currency: string;
    stock: number;
    is_default: boolean;
    /** Effective tax rate as a percentage (e.g. 16.0 for 16%). 0 if no tax assigned. */
    tax_rate: number;
    /** Human-readable tax category name(s) e.g. "VAT", "VAT + Tourism Levy". Null = exempt. */
    tax_name?: string | null;
}

export interface PosMeasurementField {
    name: string;
    unit?: string;
    required: boolean;
}

export type PosMeasurementProfile = "men" | "ladies";
export type PosMeasurementProfiles = Partial<Record<PosMeasurementProfile, PosMeasurementField[] | null>>;
export type PosMeasurementProfileVersions = Partial<Record<PosMeasurementProfile, string>>;

export interface PosProduct {
    id: number;
    name: string;
    sku: string;
    is_producible: boolean;
    measurements: PosMeasurementField[];
    measurement_profiles?: PosMeasurementProfiles | null;
    measurement_profile_versions?: PosMeasurementProfileVersions | null;
    category: { id: number; name: string } | null;
    image_url: string | null;
    variants: PosVariant[];
}

/** One "Usually bought together" chip for the POS cart. */
export interface PosSuggestion {
    product_id: number;
    name: string;
    sku: string | null;
    /** % of the anchor's baskets that historically included this product. */
    attach_rate_pct: number;
    /** Avg KES this product earns per basket where it attached. */
    avg_value: number;
    /** The in-cart product that triggered the suggestion. */
    anchor_name: string;
    /** Variant-less product price when one exists; null for variant products. */
    price: number | null;
}

export interface CartItem {
    variant_id: number | null;  // null for simple products (no variants)
    product_name: string;
    variant_name: string;
    sku: string;
    price: number;
    quantity: number;
    discount_type: "none" | "flat" | "percent";
    discount_value: number;
    image_url: string | null;
    /** Per-product effective tax rate as a percentage (e.g. 16.0). 0 means tax-exempt. */
    tax_rate: number;
}

/**
 * A till as the POS screens read it. BLIND to its own operator until a
 * manager has finalized it (Phase 4B): the server then leaves out expected
 * cash, the variance and every sales total that adds up to them — they are
 * absent, not zero — and sets `blind: true`.
 */
/**
 * A till left open from an earlier day (the morning check, 2026-10-15). Until
 * it is reported on and counted, the server refuses every sale and payment
 * with code TILL_FROM_EARLIER_DAY.
 */
export interface StaleTill {
    id: number;
    outlet_id: number;
    outlet_name: string | null;
    opened_at: string | null;
    /** "YYYY-MM-DD" (Nairobi) — the day its report is written for. */
    trading_day: string | null;
    eod_submitted: boolean;
}

/**
 * One currency's drawer inside a till (currency plan Step 2). A till holds
 * one entry per currency it has touched, its own first. Money fields past
 * `counted_cash` are absent when the till is blind to its viewer.
 */
export interface RegisterBalance {
    currency_code: string;
    is_home: boolean;
    opening_cash: number;
    counted_cash: number | null;
    expected_cash?: number;
    total_sales?: number;
    total_cash_sales?: number;
    total_card_sales?: number;
    total_mpesa_sales?: number;
    total_refunds?: number;
    variance?: number | null;
}

export interface CashRegister {
    id: number;
    outlet_id: number;
    opened_by: string | null;
    closed_by: string | null;
    /** The till's own currency; the top-level money fields are in it. */
    currency_code: string;
    /** Every currency the till holds, its own first (Step 2). */
    balances: RegisterBalance[];
    opening_cash: number;
    /** Her own count, once submitted. Null while open. */
    closing_cash: number | null;
    transaction_count: number;
    status: "open" | "counted" | "closed";
    stage: "open" | "awaiting_verification" | "finalized" | "closed_unverified";
    /** Opened before the till lifecycle existed. */
    legacy: boolean;
    blind: boolean;
    notes?: string | null;
    opened_at: string;
    closed_at?: string | null;
    finalized_at?: string | null;
    // Present only when not blind:
    expected_cash?: number;
    total_sales?: number;
    total_cash_sales?: number;
    total_card_sales?: number;
    total_mpesa_sales?: number;
    total_refunds?: number;
    variance?: number | null;
}

export interface PosOrderItem {
    id: number;
    product_id?: number | null;
    variant_id: number | null;
    product_name: string;
    variant_name: string;
    sku: string;
    quantity: number;
    unit_price: number;
    // FIX 1: raw discount type + value now returned by the backend for lossless
    // restore. Falls back gracefully for orders created before migration
    // (discount_type will be absent/'none', discount_value will be 0).
    discount_type: "none" | "flat" | "percent";
    discount_value: number;
    discount_amount: number;
    tax_amount: number;
    /** Effective tax rate percentage for this line (e.g. 16.0). 0 = exempt. */
    tax_rate?: number;
    /** Human-readable tax category name(s) for receipt display. */
    tax_name?: string | null;
    subtotal: number;
    /** True when this order line was created as a made-to-order item. */
    is_production?: boolean;
    /** Free-text production notes entered by the cashier at checkout. */
    production_notes?: string | null;
    // FIX 4: structured measurement values persisted on the order item so they
    // survive a restore without the cashier re-entering them.
    // Null for regular (non-MTO) lines or orders created before migration.
    measurement_values?: Record<string, string> | null;
    measurement_profile_snapshot?: {
        profile: PosMeasurementProfile;
        version: string;
        fields: PosMeasurementField[];
    } | null;
}

export interface PosSale {
    id: number;
    order_number: string;
    outlet_id: number;
    outlet_name?: string | null;
    // FIX 3: customer_id now returned so restore re-links the DB customer record
    // instead of creating a walk-in (id=0) every time.
    customer_id?: number | null;
    customer_name?: string | null;
    customer_phone?: string | null;
    customer_email?: string | null;
    cashier_name?: string | null;
    items: PosOrderItem[];
    subtotal: number;
    discount_amount: number;
    // FIX 2: raw cart-level discount type + value persisted separately from the
    // resolved discount_amount so restore doesn't conflate per-item and
    // cart-level discounts (which caused double-discounting).
    cart_discount_type: "none" | "flat" | "percent";
    cart_discount_value: number;
    tax_amount: number;
    total: number;
    prices_include_tax?: boolean;
    payment_method: string | null;
    payment_status?: string | null;
    payment_reference?: string | null;
    cash_received?: number | null;
    change_given?: number | null;
    status: string;
    notes?: string | null;
    /** HMAC token for the public /pay/:token payment page */
    payment_token?: string | null;
    created_at: string;
    /** Void / refund requests on this sale still waiting for a signature (Phase 4B). */
    pending_reversals?: PosPendingReversal[];
}

// ── Till voids and refunds (Phase 4B part 2) ─────────────────────────────────
// A void or a return at the till is a REQUEST. An approver signs it on this
// till with their own PIN, or later from the Approvals inbox.

export interface PosPendingReversal {
    approval_id: number;
    event: "pos_void" | "pos_refund";
    kind: "void" | "refund";
    approvable_id: number;
    version: number;
    amount: number | null;
    currency_code: string | null;
    /** The band key the request is waiting on, e.g. pos.approve_reversal. */
    awaiting: string | null;
    requested_by: string | null;
    requested_at: string | null;
    expires_at: string | null;
}

/** The engine's view of one approval request (the parts the till shows). */
export interface TillApprovalRequest {
    id: number;
    event: string;
    status: "pending" | "approved" | "rejected" | "expired" | "cancelled";
    version: number;
    approvable_id: number;
    amount: number | null;
    currency_code: string | null;
    bands: { order: number; permission: string; up_to_kes: number | null; signed: boolean }[];
    awaiting: { order: number; permission: string } | null;
    summary: { title: string; reference?: string | null; lines: string[] } | null;
}

export interface TillApprover {
    id: number;
    name: string;
    pin_set: boolean;
}

export interface DailySummary {
    date: string;
    /** Step 5: every figure is KES at each order's reporting rate; the native amounts per currency are beside it. */
    money_basis?: string;
    by_currency?: { currency_code: string; amount: number; count: number; amount_kes: number | null }[];
    unconverted?: string[];
    returns_by_currency?: { currency_code: string; amount: number; count: number; amount_kes: number | null }[];
    total_sales: number;
    total_transactions: number;
    total_returns: number;
    net_sales: number;
    cash_sales: number;
    card_sales: number;
    mpesa_sales: number;
    other_sales: number;
    average_transaction: number;
    top_products: { name: string; qty: number; revenue: number }[];
    hourly_breakdown: { hour: number; sales: number; transactions: number }[];
}

export interface SplitPayment {
    method: string;
    amount: number;
    reference?: string;
    cash_received?: number;
    proof_url?: string;         // URL of uploaded proof-of-payment file
}

export interface PosShippingMethod {
    id: number;
    name: string;
    description?: string | null;
    delivery_time?: string | null;
    cost_type: "flat_rate" | "free" | "percentage";
    /** The configured KES figure (a percent for percentage methods). */
    flat_rate: number;
    /** The fee in the cart's currency, priced by the server; null when no pricing rate. */
    fee?: number | null;
    fee_currency?: string;
    is_active: boolean;
    zone_name?: string | null;
}

export interface CreateSalePayload {
    outlet_id: number;
    customer_first_name?: string;
    customer_last_name?: string;
    customer_phone?: string;
    customer_email?: string;
    items: {
        variant_id: number | null;  // null for simple products
        product_id?: number;        // required when variant_id is null
        quantity: number;
        unit_price: number;
        discount_type: "none" | "flat" | "percent";
        discount_value: number;
    }[];
    cart_discount_type: "none" | "flat" | "percent";
    cart_discount_value: number;
    // Single payment (backwards compat)
    payment_method?: string;
    payment_reference?: string;
    cash_received?: number;
    // Split / partial payments (takes precedence when provided)
    payments?: SplitPayment[];
    notes?: string;
    tax_rate_id?: number;
    // Shipping
    shipping_amount?: number;
    shipping_method_id?: number;
    shipping_address?: string;
}

// ── API ───────────────────────────────────────────────────────────────────────

export const posApi = {
    outlets: () =>
        get<{ data: PosOutlet[] }>("/v1/admin/pos/outlets"),

    registerStatus: (outlet_id: number) =>
        get<{
            register: CashRegister | null;
            has_open_register: boolean;
            eod_submitted: boolean;
            /** The morning check is on (config pos.same_day_till_required). */
            same_day_till_required?: boolean;
            /** Her till left open from an earlier day, at any outlet. */
            stale_till?: StaleTill | null;
        }>(
            "/v1/admin/pos/register/status",
            { params: { outlet_id: String(outlet_id) } },
        ),

    openRegister: (data: {
        outlet_id: number;
        opening_cash: number;
        notes?: string;
        /** Floats in other currencies the drawer starts with, {code: amount} (Step 2). */
        opening_floats?: Record<string, number>;
    }) =>
        post<{ message: string; register: CashRegister }>("/v1/admin/pos/register/open", data),

    closeRegister: (data: {
        outlet_id: number;
        closing_cash: number;
        notes?: string;
        denomination_count?: Record<number, number>;
        /** The other currencies the drawer holds, each counted apart (Step 2). */
        counts?: { currency_code: string; counted_cash: number }[];
    }) =>
        // A blind count: the reply carries no expected figure and no variance.
        post<{ message: string; register: CashRegister }>(
            "/v1/admin/pos/register/close",
            data,
        ),

    registerHistory: (outlet_id: number, params?: Record<string, string>) =>
        get<{ data: CashRegister[] }>("/v1/admin/pos/register/history", {
            params: { outlet_id: String(outlet_id), ...params },
        }),

    products: (outlet_id: number, category_id?: number) =>
        get<{ data: PosProduct[]; meta: { total: number; current_page: number; last_page: number } }>(
            "/v1/admin/pos/products",
            { params: { outlet_id: String(outlet_id), ...(category_id ? { category_id: String(category_id) } : {}) } },
        ),

    searchProducts: (q: string, outlet_id: number) =>
        get<{ data: PosProduct[] }>("/v1/admin/pos/products/search", {
            params: { q, outlet_id: String(outlet_id) },
        }),

    // "Usually bought together" chips: given the product ids in the cart,
    // up to 4 companion products ranked by attach_rate × avg line value
    // (global basket affinities, 10-min server cache). Purely advisory —
    // an empty list is a normal answer.
    suggestions: (productIds: number[]) =>
        get<{ suggestions: PosSuggestion[] }>("/v1/admin/pos/suggestions", {
            params: { product_ids: productIds },
        }),

    createSale: (data: CreateSalePayload) =>
        post<{ message: string; order: PosSale; change: number }>("/v1/admin/pos/sales", data),

    sales: (outlet_id: number, params?: Record<string, string>) =>
        get<{ data: PosSale[]; meta: { total: number; current_page: number; last_page: number } }>("/v1/admin/pos/sales", {
            params: { outlet_id: String(outlet_id), ...params },
        }),

    saleDetail: (id: number) =>
        get<{ sale: PosSale }>(`/v1/admin/pos/sales/${id}`),

    /** Ask for a void (202). The sale is voided only when an approver signs. */
    voidSale: (id: number, reason: string) =>
        post<{ message: string; approval: TillApprovalRequest; pending: PosPendingReversal[] }>(
            `/v1/admin/pos/sales/${id}/void`, { reason }),

    saleReversals: (id: number) =>
        get<{ sale_id: number; pending: PosPendingReversal[]; till_closed: boolean }>(
            `/v1/admin/pos/sales/${id}/reversals`),

    /** Who could sign this request now, at this till. */
    tillApprovers: (approvalId: number) =>
        get<{ data: TillApprover[] }>(`/v1/admin/pos/approvals/${approvalId}/approvers`),

    /** The approver signs on this till with THEIR terminal PIN. */
    pinSign: (approvalId: number, data: {
        approver_id: number;
        pin: string;
        decision?: "approve" | "reject";
        reason?: string;
        version?: number;
    }) =>
        post<{ message: string; request: TillApprovalRequest; pending: PosPendingReversal[] }>(
            `/v1/admin/pos/approvals/${approvalId}/pin-sign`, data),

    /**
     * Phase 2 two-step checkout: create the order without a payment so that
     * the payment modal has a real order ID to work against.
     */
    createPendingOrder: (data: Record<string, any>) =>
        post<{
            message: string;
            order_id: number;
            order_number: string;
            total_amount: number;
            currency_code: string;
            is_deposit: boolean;
            deposit_amount: number | null;
            order: PosSale;
            production_orders: string[];
        }>("/v1/admin/pos/pending-order", data),

    /**
     * Update an existing pending (unpaid) POS order - items, discounts,
     * shipping, and customer - without creating a new order or voiding.
     * Used when the cashier resumes a sale and makes changes to it.
     */
    updatePendingOrder: (id: number, data: Record<string, any>) =>
        patch<{
            message: string;
            order_id: number;
            order_number: string;
            total_amount: number;
            currency_code: string;
            order: PosSale;
        }>(`/v1/admin/pos/pending-order/${id}`, data),

    /**
     * Phase 2 two-step checkout: record payment(s) against a pending order.
     * Accepts FormData (with proof_of_payment file) or a plain object.
     */
    recordPosPay: (orderId: number, data: FormData | Record<string, any>) =>
        post<{
            message: string;
            order: PosSale;
            change: number;
            payment_status: string;
            needs_approval: boolean;
            proof_uploaded: boolean;
        }>(`/v1/admin/pos/pending-order/${orderId}/pay`, data as any),

    /**
     * Fetch any existing unpaid pending POS order for the given outlet/cashier.
     * Called on outlet selection so the cashier can resume from where they left
     * off after a page refresh or tab switch - without creating a duplicate order.
     * Returns null when no open pending order exists for the outlet.
     */
    getPendingOrder: (outletId: number) =>
        get<{
            order_id: number;
            order_number: string;
            total_amount: number;
            currency_code: string;
            order: PosSale;
        } | null>(`/v1/admin/pos/pending-order/open?outlet_id=${outletId}`),

    emailReceipt: (id: number, email: string) =>
        post<{ message: string }>(`/v1/admin/pos/sales/${id}/email-receipt`, { email }),

    processReturn: (data: {
        original_order_id: number;
        items: { variant_id: number | null; quantity: number }[];
        reason: string;
        refund_method: string;
    }) =>
        // Ask for a refund (202). It is made only when an approver signs.
        post<{
            message: string;
            refund_request_id: number;
            refund_amount: number;
            approval: TillApprovalRequest;
            pending: PosPendingReversal[];
        }>(
            "/v1/admin/pos/returns",
            data,
        ),

    returns: (outlet_id: number, params?: Record<string, string>) =>
        get<{ data: unknown[] }>("/v1/admin/pos/returns", {
            params: { outlet_id: String(outlet_id), ...params },
        }),

    dailySummary: (outlet_id: number, date?: string) =>
        get<{ summary: DailySummary }>("/v1/admin/pos/reports/daily", {
            params: { outlet_id: String(outlet_id), ...(date ? { date } : {}) },
        }),

    getUserEodReport: (outlet_id: number, date: string) =>
        get<{
            summary: {
                date: string;
                outlet_id: number;
                register_id: number | null;
                orders: {
                    id: number;
                    order_number: string;
                    customer_name: string;
                    total_amount: number;
                    amount_paid: number;
                    balance: number;
                    payment_status: string;
                }[];
                existing_report: {
                    id: number;
                    order_notes: Record<string, string>;
                    sentiments: string;
                    submitted_at: string | null;
                    acknowledged_at: string | null;
                    comments: { id: number; body: string; user_id: number; user_name: string; created_at: string }[];
                } | null;
            };
        }>(
            "/v1/admin/pos/reports/user-eod",
            { params: { outlet_id: String(outlet_id), date } },
        ),

    saveUserEodReport: (data: {
        outlet_id: number;
        date: string;
        register_id: number;
        order_notes: Record<string, string>;
        sentiments: string;
    }) =>
        post<{ message: string; report_id: number }>(
            "/v1/admin/pos/reports/user-eod",
            data,
        ),

    // Phase 4A: the autocomplete returns name + phone + id only, from
    // 3 characters, at most 20 results, scoped before matching.
    searchCustomers: (q: string) =>
        get<{ data: { id: number; name: string; phone: string | null; email?: string | null }[] }>(
            "/v1/admin/pos/customers/search",
            { params: { q } },
        ),

    // Phase 4A: reveal one contact of the customer on THIS sale. Audited
    // server-side (actor, field, reason, sale, IP, session); 20 an hour.
    revealCustomerContact: (
        customerId: number,
        data: {
            field: "phone" | "email" | "address";
            reason: RevealReason;
            context: { type: "order" | "shipment"; id: number };
        },
    ) =>
        post<{ field: string; value: string | Record<string, string | null> | null }>(
            `/v1/admin/customers/${customerId}/reveal`,
            data,
        ),

    // Uses the POS-scoped route (pos.access permission), NOT
    // /v1/admin/shipping/methods, which requires settings.view — a
    // back-office permission pos_clerk / outlet_manager don't have and
    // shouldn't need just to ring up a delivery sale.
    shippingMethods: (currency?: string) =>
        get<{ data: PosShippingMethod[] }>("/v1/admin/pos/shipping-methods", currency ? { params: { currency } } : undefined),
};
