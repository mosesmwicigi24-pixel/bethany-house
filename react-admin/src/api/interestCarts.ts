import { get } from "./client";

interface InterestItem {
    slug: string;
    quantity: number;
    size?: string;
    measurements?: Record<string, string>;
}

export interface InterestCartRow {
    id: number;
    token: string;
    channel: string;
    last_channel: string | null;
    status: string;
    name: string | null;
    phone: string | null;
    church: string | null;
    items: InterestItem[];
    subtotal: string | null;
    currency: string | null;
    order_ref: string | null;
    source_path: string | null;
    updated_at: string;
}

interface InterestCartPage {
    data: InterestCartRow[];
    current_page: number;
    last_page: number;
    total: number;
}

export const INTEREST_CART_STATUS_LABELS: Record<string, string> = {
    active_cart:      "Active cart",
    checkout_started: "Checkout started",
    online_order:     "Ordered online",
    whatsapp_order:   "Ordered on WhatsApp",
    abandoned:        "Abandoned",
};

export const interestCartsApi = {
    list: (params: {
        q?: string;
        status?: string;
        channel?: string;
        start_date?: string;
        end_date?: string;
        page: number;
        per_page?: number;
    }) => get<InterestCartPage>("/v1/admin/interest-carts", { params }),
};
