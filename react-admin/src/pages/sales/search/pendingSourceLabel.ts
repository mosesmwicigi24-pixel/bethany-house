/** Pending API source falls back to legacy order_type when a bucket is missing.
 * Legacy pos/online do not identify the sales channel; avoid guessing. */
export function pendingSourceLabel(source: string | null): string {
    switch (source) {
        case "till": return "Pending · Till sale";
        case "web": return "Pending · Web order";
        case "chat": case "whatsapp": return "Pending · Chat order";
        case "quoted": return "Pending · Quoted sale";
        default: return "Pending order";
    }
}
