import { api, get, post, put, del } from "./client";
import { paginationMeta, type PaginationMeta } from "./pagination";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface Customer {
    id: number;
    // user_id is null for phone-only / walk-in customers created from admin
    user_id: number | null;
    customer_number: string;
    // Denormalised copies (stored on customers table directly)
    first_name: string;
    last_name: string;
    // Email is optional - phone-only customers may not have one
    email?: string | null;
    phone?: string | null;
    // Customer-specific fields
    customer_type: "individual" | "business";
    company?: string | null;
    tax_id?: string | null;
    preferred_language: string;
    preferred_currency: string;
    status: "active" | "inactive" | "suspended";
    notes?: string | null;
    loyalty_points?: number;
    credit_limit?: number;
    // True when this customer has login credentials for the online portal
    is_portal_user?: boolean;
    // Computed / joined
    total_orders?: number;
    total_spent?: number;
    last_order_date?: string | null;
    last_order?: { id: number; order_number: string | null; created_at: string } | null;
    created_at: string;
    // user is null for walk-in customers with no portal account
    user: {
        id: number;
        first_name: string;
        last_name: string;
        email?: string | null;
        phone?: string | null;
        status: "active" | "inactive" | "suspended";
        avatar_url?: string | null;
        created_at: string;
    } | null;
    addresses?: CustomerAddress[];
}

export interface CustomerAddress {
    id: number;
    name: string;
    address_line_1: string;
    address_line_2?: string | null;
    city: string;
    state?: string | null;
    country: string;
    postal_code?: string | null;
    phone: string;
    is_default: boolean;
}

export interface CustomerStats {
    total_orders: number;
    /** The subset of those orders that count as income (Order::scopeRecognised). */
    recognised_orders: number;
    total_spent: number;
    average_order_value: number;
    last_order_date: string | null;
    online_orders: number;
    pos_orders: number;
    cancelled_orders: number;
}

export interface CustomerFormData {
    first_name: string;
    last_name: string;
    // Optional - phone-only customers don't need an email
    email?: string;
    phone?: string;
    type?: "individual" | "business";
    company_name?: string;
    tax_number?: string;
    preferred_language?: string;
    preferred_currency?: string;
    notes?: string;
}

/** Minimal payload for the quick-create inline widget */
export interface CustomerQuickCreateData {
    first_name: string;
    last_name: string;
    email?: string;
    phone?: string;
}

/** Returned by quickCreate - just enough to link to an order */
export interface CustomerQuickResult {
    id: number;
    first_name: string;
    last_name: string;
    email?: string | null;
    phone?: string | null;
    customer_number: string;
    is_portal_user: boolean;
}

export interface CustomerFilters {
    search?: string;
    status?: string;
    type?: string;
    sort_by?: string;
    sort_order?: "asc" | "desc";
    per_page?: number | string;
    page?: number | string;
}

export interface CustomerDirectoryRow {
    directory_key: string;
    phone: string | null;
    name: string | null;
    email: string | null;
    country_code: string | null;
    sources: string[];
    first_seen: string | null;
    last_seen: string | null;
    customer_count: number;
    neema_people: number;
    shared_phone: boolean;
    archived_phone: boolean;
    customer_records: { id: number; name: string | null }[];
    purchases: number;
    last_order_id: number | null;
    last_order_number: string | null;
    last_purchase_at: string | null;
}

export interface CustomerDirectoryFilters {
    search?: string;
    source?: string;
    purchase?: "purchased" | "enquiry";
    sort?: "newest" | "oldest" | "name_asc" | "name_desc";
    page: number;
    per_page: number;
}

// ── API ───────────────────────────────────────────────────────────────────────

export const customersApi = {
    list: async (params?: CustomerFilters) => {
        const result = await get<{
            data: Customer[];
            meta?: PaginationMeta;
            directory_available?: boolean;
            summary?: {
                total: number;
                active: number;
                inactive: number;
                new_this_month: number;
            };
        } & Partial<PaginationMeta>>("/v1/admin/customers", { params: params as Record<string, string> });
        return { ...result, meta: paginationMeta(result) };
    },

    directory: async (params: CustomerDirectoryFilters) => {
        const result = await get<{
            data: CustomerDirectoryRow[];
            summary: { total: number; purchased: number; enquiry: number };
            neema_sync: { synced_at: string; contact_count: number } | null;
        } & Partial<PaginationMeta>>("/v1/admin/customers/directory", { params });
        return { ...result, meta: paginationMeta(result) };
    },

    createDirectoryProfile: (data: { phone: string; first_name: string; last_name: string }) =>
        post<{ customer_id: number; created: boolean }>("/v1/admin/customers/directory/profile", data),

    get: (id: number) =>
        get<{ customer: Customer; stats: CustomerStats }>(
            `/v1/admin/customers/${id}`,
        ),

    create: (data: CustomerFormData) =>
        post<{ message: string; customer: Customer }>(
            "/v1/admin/customers",
            data,
        ),

    update: (id: number, data: Partial<CustomerFormData>) =>
        put<{ message: string; customer: Customer }>(
            `/v1/admin/customers/${id}`,
            data,
        ),

    updateStatus: (id: number, status: "active" | "inactive" | "suspended") =>
        put<{ message: string }>(`/v1/admin/customers/${id}/status`, {
            status,
        }),

    delete: (id: number) =>
        del<{ message: string }>(`/v1/admin/customers/${id}`),

    orders: (id: number, params?: Record<string, string>) =>
        get<{ data: import("./orders").Order[]; meta: { total: number } }>(
            `/v1/admin/customers/${id}/orders`,
            { params },
        ),

    /**
     * Quick-create a customer inline (used during order / production-order intake).
     * Only first_name + last_name + (email OR phone) required.
     */
    quickCreate: (data: CustomerQuickCreateData) =>
        post<{ message: string; customer: CustomerQuickResult }>(
            "/v1/admin/customers/quick-create",
            data,
        ),

    /**
     * Send a portal activation / password-reset link to an existing customer.
     * Creates a User account if one doesn't exist yet.
     * Requires the customer to have an email address.
     */
    inviteToPortal: (id: number) =>
        post<{ message: string }>(
            `/v1/admin/customers/${id}/invite-to-portal`,
            {},
        ),

    /**
     * The phone book shaped for Google Contacts (owner, 2026-10-20): one row
     * per phone with the best name the hub holds, an empty name when it holds
     * none. The owner account only, password and two-step code typed each
     * time; the server refuses everyone else (403), a wrong password or code
     * (422) and five wrong tries in a row (429).
     */
    exportGoogleContacts: async (data: { password: string; code: string }) => {
        const res = await api.post<Blob>(
            "/v1/admin/customers/export/google-contacts",
            data,
            { responseType: "blob" },
        );
        const disposition = String(res.headers["content-disposition"] ?? "");
        const name = disposition.match(/filename="?([^";\n]+)"?/i)?.[1]
            ?? "bethany-house-google-contacts.csv";
        return {
            file: new File([res.data], name, { type: "text/csv" }),
            contacts: Number(res.headers["x-contacts"] ?? 0),
            unnamed: Number(res.headers["x-contacts-unnamed"] ?? 0),
            merged: Number(res.headers["x-contacts-merged"] ?? 0),
        };
    },
};
