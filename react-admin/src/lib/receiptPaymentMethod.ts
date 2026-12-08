/** Display labels only: never rewrite the payment method stored or sent to APIs. */
type ReceiptPaymentIcon = "cash" | "phone" | "card" | "bank" | "money";
type ReceiptPaymentMethod = { label: string; icon: ReceiptPaymentIcon };

// Known codes used by the Hub and payment link. Unknown provider codes remain
// visible verbatim instead of being guessed or misidentified.
const METHODS: Record<string, ReceiptPaymentMethod> = {
    cash:             { label: "Cash", icon: "cash" },
    cash_on_delivery: { label: "Cash on delivery", icon: "cash" },
    mpesa:            { label: "M-Pesa", icon: "phone" },
    m_pesa:           { label: "M-Pesa", icon: "phone" },
    mpesa_manual:     { label: "M-Pesa (Send Money)", icon: "phone" },
    card:             { label: "Card", icon: "card" },
    card_paystack:    { label: "Card (Paystack)", icon: "card" },
    paystack:         { label: "Paystack", icon: "card" },
    bank_transfer:    { label: "Bank transfer", icon: "bank" },
    inmpaybill:       { label: "I&M Paybill", icon: "bank" },
    mukuru:           { label: "Mukuru", icon: "money" },
    wu_moneygram:     { label: "Western Union / MoneyGram", icon: "money" },
    other:            { label: "Other", icon: "money" },
};

export function receiptPaymentMethod(code: string | null | undefined): ReceiptPaymentMethod {
    if (!code) return { label: "—", icon: "money" };
    return Object.prototype.hasOwnProperty.call(METHODS, code)
        ? METHODS[code]
        : { label: code, icon: "money" };
}

/** Never describe a rejected or unknown payment as awaiting approval. */
export function paymentRowStatus(p: { requires_approval?: boolean; approval_status?: string | null; status?: string | null }): string {
    if (p.requires_approval && p.approval_status === "rejected") return "Rejected";
    if (p.requires_approval && (p.approval_status === "pending_review" || p.approval_status === "pending")) return "Pending approval";
    if (p.requires_approval && p.approval_status !== "approved") return p.approval_status?.replace(/_/g, " ") || "Approval status unavailable";
    return p.status || "Status unavailable";
}


/** A removed payment must remain identifiable to assistive technology. */
export function paymentRowAccessibleStatus(p: { removed_at?: string | null; requires_approval?: boolean; approval_status?: string | null; status?: string | null }): string {
    const status = paymentRowStatus(p);
    return p.removed_at ? `Deleted, ${status}` : status;
}


/** Approval labels preserve rejected and unknown provider states. */
export function receiptApprovalLabel(status: string | null | undefined): string {
    if (status === "approved") return "✓ Approved";
    if (status === "rejected") return "✗ Rejected";
    if (status === "pending_review" || status === "pending") return "⏳ Awaiting approval";
    return status?.replace(/_/g, " ") || "Approval status unavailable";
}
