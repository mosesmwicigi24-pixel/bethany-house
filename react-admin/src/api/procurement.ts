import { get, post, put, patch, del } from "@/api/client";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SupplierStatus = "active" | "inactive";
export type POStatus =
    | "draft"
    | "pending_approval"
    | "approved"
    | "ordered"
    | "partially_received"
    | "received"
    | "cancelled";

export interface Supplier {
    id: number;
    company_code: string | null;
    name: string;
    contact_person: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    city: string | null;
    country: string | null;
    payment_terms: string | null;
    supply_category: string | null;
    notes: string | null;
    status: SupplierStatus;
    created_at: string;
    updated_at: string;
}

export interface SupplierStats {
    total_orders: number;
    pending_orders: number;
    /** KES at the reporting rate; orders in a currency with no rate are left out. */
    total_value: number;
    unconverted_orders?: number;
    last_order_date: string | null;
}

export interface SupplierPerformance {
    avg_delivery_variance: number;
    on_time_deliveries: number;
    late_deliveries: number;
    quality_rate: number;
    total_received: number;
    total_rejected: number;
}

export interface SupplierContact {
    id: number;
    supplier_id: number;
    name: string;
    role: string | null;
    email: string | null;
    phone: string | null;
    notes: string | null;
    created_at: string;
}

export interface SupplierDocument {
    id: number;
    supplier_id: number;
    name: string;
    type: string | null;
    url: string;
    created_at: string;
}

export interface POItem {
    id: number;
    purchase_order_id: number;
    item_type: "product" | "material";
    description?: string;
    product_id?: number | null;
    product_variant_id?: number | null;
    material_id?: number | null;
    item_id: number;
    quantity: number;
    quantity_received: number;
    unit_price: number;
    subtotal: number;
    total_price?: number;
    product?: { id: number; name: string; sku: string };
    material?: { id: number; name: string; unit: string };
}

export interface PurchaseOrder {
    id: number;
    po_number: string;
    supplier_id: number;
    supplier?: Supplier;
    status: POStatus;
    order_date: string | null;
    expected_delivery_date: string;
    ordered_at: string | null;
    received_at: string | null;
    approved_at: string | null;
    approved_by?: { id: number; first_name: string; last_name: string } | null;
    currency: string;
    currency_code?: string;
    subtotal: number;
    shipping_cost: number;
    shipping_amount?: number;
    tax: number;
    tax_amount?: number;
    total: number;
    total_amount?: number;
    payment_terms: string | null;
    payment_status: string | null;
    invoice_number: string | null;
    /** Owner edits (2026-10-16): 0 = as first issued; shown as "Rev N". */
    revision?: number;
    supplier_invoice_number?: string | null;
    supplier_invoice_date?: string | null;
    supplier_invoice_amount?: number | string | null;
    is_paid: boolean;
    notes: string | null;
    items: POItem[];
    created_by?: { id: number; first_name: string; last_name: string };
    received_by?: { id: number; first_name: string; last_name: string };
    created_at: string;
    updated_at: string;
}

export interface POStatistics {
    total: number;
    draft: number;
    pending_approval: number;
    approved: number;
    ordered: number;
    partially_received: number;
    received: number;
    cancelled: number;
    total_value: number;
    outstanding_value: number;
}

export interface GRNItem {
    po_item_id: number;
    quantity_received: number;
    quantity_rejected?: number;
    quality_status: "passed" | "rejected";
    notes?: string;
}

export interface GRN {
    id: number;
    grn_number: string;
    purchase_order_id: number;
    received_date: string | null;
    received_at?: string;
    location_type?: string;
    outlet_id?: number | null;
    notes?: string | null;
    invoice_number?: string | null;
    received_by?: { id: number; first_name: string; last_name: string } | null;
}

export interface GRNDetail {
    grn: {
        id: number;
        grn_number: string;
        purchase_order_id: number;
        received_date: string | null;
        notes: string | null;
        invoice_number?: string | null;
        outlet_id?: number | null;
        revision?: number;
        created_at: string;
        purchase_order: {
            id: number;
            po_number: string;
            supplier?: { id: number; name: string; company_code: string | null } | null;
        } | null;
        received_by: { id: number; first_name: string; last_name: string } | null;
        items: Array<{
            id: number;
            quantity_received: number;
            quantity_rejected: number;
            condition: string;
            notes: string | null;
            purchase_order_item: {
                id: number;
                item_type: string;
                description: string;
                unit_price: number;
                product: { name: string; sku: string } | null;
                material: { name: string } | null;
            } | null;
        }>;
    };
}

export interface PurchaseReturn {
    id: number;
    return_number: string;
    purchase_order_id: number;
    po_number?: string;
    supplier_name?: string;
    total_items?: number;
    notes?: string;
    created_at: string;
    items: Array<{ po_item_id: number; quantity: number; reason: string }>;
}

export interface PaginatedResponse<T> {
    data: T[];
    meta: {
        current_page: number;
        last_page: number;
        per_page: number;
        total: number;
        from: number;
        to: number;
    };
}

// ─── Supplier API ─────────────────────────────────────────────────────────────

export const supplierApi = {
    list: (params?: Record<string, string | number>) =>
        get<PaginatedResponse<Supplier>>("/v1/admin/suppliers", { params }),

    export: () =>
        get<Blob>("/v1/admin/suppliers/export"),

    get: (id: number) =>
        get<{
            supplier: Supplier;
            stats: SupplierStats;
            recent_orders: PurchaseOrder[];
        }>(`/v1/admin/suppliers/${id}`),

    create: (data: Partial<Supplier>) =>
        post<{ message: string; supplier: Supplier }>("/v1/admin/suppliers", data),

    update: (id: number, data: Partial<Supplier>) =>
        put<{ message: string; supplier: Supplier }>(
            `/v1/admin/suppliers/${id}`,
            data,
        ),

    delete: (id: number) =>
        del<{ message: string }>(`/v1/admin/suppliers/${id}`),

    performance: (id: number) =>
        get<SupplierPerformance>(`/v1/admin/suppliers/${id}/performance`),

    purchaseOrders: (id: number, params?: Record<string, string>) =>
        get<PaginatedResponse<PurchaseOrder>>(
            `/v1/admin/suppliers/${id}/purchase-orders`,
            { params },
        ),

    updateRating: (id: number, rating: number) =>
        put<{ message: string }>(`/v1/admin/suppliers/${id}/rating`, { rating }),

    contacts: (id: number) =>
        get<{ data: SupplierContact[] }>(`/v1/admin/suppliers/${id}/contacts`),

    addContact: (id: number, data: Partial<SupplierContact>) =>
        post<{ message: string; contact: SupplierContact }>(
            `/v1/admin/suppliers/${id}/contacts`,
            data,
        ),

    documents: (id: number) =>
        get<{ data: SupplierDocument[] }>(`/v1/admin/suppliers/${id}/documents`),

    uploadDocument: (id: number, formData: FormData) =>
        post<{ message: string; document: SupplierDocument }>(
            `/v1/admin/suppliers/${id}/documents`,
            formData,
        ),
};

// ─── Purchase Order API ───────────────────────────────────────────────────────

/** What the New PO form pre-fills for a picked product (PurchaseOrderController::itemCosts). */
export interface POItemCostLine {
    /** The price book's KES cost (variant's, else the product's); null = none, or not visible to you. */
    kes_cost: number | null;
    /** That cost in the PO's currency at the reporting rate; null when there is no cost or no rate. */
    unit_price: number | null;
}
export interface POItemCosts {
    product: POItemCostLine & { id: number; sku: string; name: string };
    currency: string;
    rate_to_kes: number | null;
    rate_missing: boolean;
    cost_visible: boolean;
    variants: Array<POItemCostLine & {
        id: number;
        sku: string;
        variant_name: string | null;
        attributes: Record<string, string>;
    }>;
}

export const purchaseOrderApi = {
    /** Currencies a PO may be raised in: only those with a reporting rate are allowed. */
    currencies: () =>
        get<{ data: Array<{ code: string; rate_to_kes: number | null; allowed: boolean }> }>(
            "/v1/admin/purchase-orders/currencies",
        ),

    itemCosts: (productId: number, currency: string) =>
        get<POItemCosts>(`/v1/admin/purchase-orders/item-costs/${productId}`, { params: { currency } }),

    list: (params?: Record<string, string | number>) =>
        get<PaginatedResponse<PurchaseOrder>>("/v1/admin/purchase-orders", {
            params,
        }),

    statistics: () =>
        get<POStatistics>("/v1/admin/purchase-orders/statistics"),

    get: (id: number) =>
        get<{ purchase_order: PurchaseOrder; receiving_history: GRN[] }>(
            `/v1/admin/purchase-orders/${id}`,
        ),

    create: (data: {
        supplier_id: number;
        expected_delivery_date: string;
        currency: string;
        shipping_cost?: number;
        tax?: number;
        payment_terms?: string;
        notes?: string;
        items: Array<{
            type: "product" | "material";
            item_id: number;
            /** One of the product's variants — stock is received onto it. */
            product_variant_id?: number | null;
            quantity: number;
            unit_price: number;
        }>;
    }) =>
        post<{ message: string; purchase_order: PurchaseOrder }>(
            "/v1/admin/purchase-orders",
            data,
        ),

    // One click from the reports attention feed: server builds draft PO(s)
    // from the stock-runway suggestion data (one per most-recent supplier).
    createFromSuggestions: (materialIds: number[]) =>
        post<{
            message: string;
            purchase_orders: Array<{
                id: number;
                po_number: string;
                supplier_id: number;
                total_amount: number;
            }>;
        }>("/v1/admin/purchase-orders/from-suggestions", {
            material_ids: materialIds,
        }),

    update: (id: number, data: Partial<PurchaseOrder>) =>
        put<{ message: string; purchase_order: PurchaseOrder }>(
            `/v1/admin/purchase-orders/${id}`,
            data,
        ),

    delete: (id: number) =>
        del<{ message: string }>(`/v1/admin/purchase-orders/${id}`),

    updateStatus: (id: number, status: POStatus, notes?: string) =>
        patch<{ message: string; purchase_order: PurchaseOrder }>(
            `/v1/admin/purchase-orders/${id}/status`,
            { status, notes },
        ),

    receive: (
        id: number,
        data: {
            items: GRNItem[];
            location_type: "warehouse" | "outlet";
            outlet_id?: number;
            notes?: string;
        },
    ) =>
        post<{
            message: string;
            /** Lines whose cost was left as it was (no reporting rate for the PO's currency). */
            cost_notes?: string[];
            receipt_number: string;
            purchase_order: PurchaseOrder;
        }>(`/v1/admin/purchase-orders/${id}/receive`, data),

    createReturn: (
        id: number,
        data: {
            items: Array<{
                po_item_id: number;
                quantity: number;
                reason: string;
            }>;
            notes?: string;
        },
    ) =>
        post<{ message: string; return_number: string }>(
            `/v1/admin/purchase-orders/${id}/return`,
            data,
        ),

    submit: (id: number) =>
        post<{ message: string; purchase_order: PurchaseOrder }>(
            `/v1/admin/purchase-orders/${id}/submit`,
            {},
        ),

    approve: (id: number, notes?: string) =>
        post<{ message: string; purchase_order: PurchaseOrder }>(
            `/v1/admin/purchase-orders/${id}/approve`,
            { notes },
        ),

    /** Receive everything still outstanding on several orders, into one place. */
    receiveBulk: (data: {
        purchase_order_ids: number[]; location_type: "warehouse" | "outlet"; outlet_id?: number;
        date_mode: "today" | "order_date"; notes?: string;
    }) =>
        post<{ message: string; received: BulkReceivedRow[]; skipped: BulkSkippedRow[] }>(
            "/v1/admin/purchase-orders/receive/bulk", data,
        ),

    reject: (id: number, reason: string) =>
        post<{ message: string; purchase_order: PurchaseOrder }>(
            `/v1/admin/purchase-orders/${id}/reject`,
            { reason },
        ),

    cancel: (id: number, reason: string) =>
        post<{ message: string; purchase_order: PurchaseOrder }>(
            `/v1/admin/purchase-orders/${id}/cancel`,
            { reason },
        ),

    auditLog: (id: number) =>
        get<{ logs: Array<{
            id: number; event: string; label: string; description: string;
            properties: Record<string, any>; actor_name: string;
            actor_email: string; ip_address: string; created_at: string;
        }> }>(`/v1/admin/purchase-orders/${id}/audit-log`),
};

// ─── GRN API ──────────────────────────────────────────────────────────────────

/** A document as it was before an owner edit (DocumentRevision). */
export interface DocumentRevision {
    id: number;
    revision: number;
    reason: string;
    changes: string[];
    snapshot: Record<string, any>;
    created_at: string;
    by: string | null;
}

export interface POReviseLine {
    id?: number;
    type: "product" | "material";
    item_id: number;
    product_variant_id?: number | null;
    quantity: number;
    unit_price: number;
}

export interface POReviseData {
    reason: string;
    expected_delivery_date?: string;
    payment_terms?: string | null;
    notes?: string | null;
    shipping_cost?: number;
    tax?: number;
    supplier_invoice_number?: string | null;
    supplier_invoice_date?: string | null;
    supplier_invoice_amount?: number | null;
    items: POReviseLine[];
}

export const poRevisionApi = {
    // The owner edits the whole order at any status but cancelled (super admin only).
    revise: (id: number, data: POReviseData) =>
        put<{ message: string; purchase_order: PurchaseOrder; changes: string[]; notes: string[] }>(
            `/v1/admin/purchase-orders/${id}/revise`, data),
    revisions: (id: number) =>
        get<{ current_revision: number; revisions: DocumentRevision[] }>(`/v1/admin/purchase-orders/${id}/revisions`),
    // The supplier's own invoice: anyone who raises orders may record it, at any status but cancelled.
    recordSupplierInvoice: (id: number, data: { supplier_invoice_number: string | null; supplier_invoice_date: string | null; supplier_invoice_amount: number | null }) =>
        put<{ message: string }>(`/v1/admin/purchase-orders/${id}`, data),
    correctGrn: (grnId: number, data: { reason: string; lines: Array<{ grn_item_id: number; quantity_received: number }> }) =>
        post<{ message: string; changes: string[] }>(`/v1/admin/grn/${grnId}/corrections`, data),
    grnRevisions: (grnId: number) =>
        get<{ current_revision: number; revisions: DocumentRevision[] }>(`/v1/admin/grn/${grnId}/revisions`),
};

export const grnApi = {
    list: (params?: Record<string, string | number>) =>
        get<PaginatedResponse<GRN>>("/v1/admin/grn", { params }),

    get: (id: number) =>
        get<GRNDetail>(`/v1/admin/grn/${id}`),

    print: (id: number) =>
        post<{ message: string }>(`/v1/admin/grn/${id}/print`, {}),

    pdf: (id: number) =>
        get<Blob>(`/v1/admin/grn/${id}/pdf`),
};

// ─── Purchase Returns API ─────────────────────────────────────────────────────

export const purchaseReturnApi = {
    list: (params?: Record<string, string | number>) =>
        get<PaginatedResponse<PurchaseReturn>>("/v1/admin/purchase-returns", {
            params,
        }),

    get: (id: number) =>
        get<PurchaseReturn>(`/v1/admin/purchase-returns/${id}`),
};
// ── Supplier payments (the payables ledger) ──────────────────────────────────

export interface SupplierPayment {
    id: number;
    payment_number: string;
    purchase_order_id: number;
    amount: string;
    currency_code: string;
    rate_to_kes: string | null;
    amount_kes: string | null;
    method: string;
    reference: string | null;
    paid_at: string;
    notes: string | null;
    voided_at: string | null;
    void_reason: string | null;
    recorded_by: number;
    recorder?: { id: number; first_name?: string; last_name?: string } | null;
    voider?: { id: number; first_name?: string; last_name?: string } | null;
}

export interface PayableSummary {
    currency: string;
    /** Goods sent back on approved returns, at the order's prices. */
    returned: number;
    payable: number;
    payable_source: "supplier_invoice" | "po_total";
    paid: number;
    paid_kes: number;
    balance: number;
    balance_kes: number | null;
    balance_kes_basis: string | null;
    status: "unpaid" | "partially_paid" | "paid" | "overpaid";
    /** Approved/paid expenses linked to this order (they are in the P&L). */
    linked_expenses: { count: number; amount_kes: number };
}

export interface SupplierPayableRow {
    supplier_id: number;
    supplier: string;
    currency: string;
    orders: number;
    payable: number;
    paid: number;
    balance: number;
    balance_kes: number | null;
}

export const supplierPaymentApi = {
    list: (poId: number) =>
        get<{ summary: PayableSummary; payments: SupplierPayment[] }>(`/v1/admin/purchase-orders/${poId}/payments`),

    record: (poId: number, data: {
        amount: number; method: string; reference?: string; paid_at?: string; notes?: string; client_request_id: string;
    }) =>
        post<{ message: string; payment: SupplierPayment; summary: PayableSummary }>(`/v1/admin/purchase-orders/${poId}/payments`, data),

    void: (poId: number, paymentId: number, reason: string) =>
        post<{ message: string; summary: PayableSummary }>(`/v1/admin/purchase-orders/${poId}/payments/${paymentId}/void`, { reason }),

    payables: () =>
        get<{ data: SupplierPayableRow[]; total_owed_kes: number; unconverted: string[]; basis: string }>(
            "/v1/admin/purchase-orders/payables",
        ),

    /** Every order that still owes its supplier money. */
    owedOrders: () =>
        get<{ data: OwedOrder[]; total_owed_kes: number; unconverted: string[] }>(
            "/v1/admin/purchase-orders/payables/orders",
        ),

    /** Mark several orders as paid in full: one payment each, for what it owes. */
    bulkPay: (data: {
        purchase_order_ids: number[]; method: string; reference?: string;
        date_mode: "order_date" | "one_date"; paid_at?: string; notes?: string; client_request_id: string;
    }) =>
        post<{ message: string; paid: BulkPaidRow[]; skipped: BulkSkippedRow[] }>(
            "/v1/admin/purchase-orders/payments/bulk", data,
        ),
};

export interface OwedOrder {
    id: number; po_number: string; supplier_id: number; supplier: string;
    order_date: string | null; status: string; currency: string;
    payable: number; paid: number; balance: number; balance_kes: number | null;
}
export interface BulkPaidRow {
    id: number; po_number: string; payment_number: string;
    amount: number; currency: string; amount_kes: number | null; paid_at: string | null;
}
export interface BulkReceivedRow {
    id: number; po_number: string; receipt_number: string | null; received_date: string | null; lines: number; cost_notes: string[];
}
export interface BulkSkippedRow { id: number; po_number: string | null; reason: string }
