/** Preview only an explicitly priced row in the order's own currency. */
export function exactOrderCurrencyPrice(
    rows: ReadonlyArray<{ currency_code: string; regular_price: number | string | null }> | undefined,
    currency: string,
): number | null {
    const row = rows?.find((price) => price.currency_code === currency);
    const value = Number(row?.regular_price);
    // Server catalogue pricing treats zero/negative rows as absent.
    return row && Number.isFinite(value) && value > 0 ? value : null;
}

/** A blank field means the server resolves the catalogue price in order currency. */
export function orderItemPriceDecision(text: string, preview: number | null): {
    unitPrice: number;
    useCataloguePrice: boolean;
    pricePending: boolean;
} | null {
    if (text.trim() === "") {
        return { unitPrice: preview ?? 0, useCataloguePrice: true, pricePending: preview === null };
    }
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return null;
    return { unitPrice: value, useCataloguePrice: false, pricePending: false };
}

/** Do not send a preview as a user-entered price: resolve it on the server. */
export function orderItemUnitPricePayload(line: {
    isNew?: boolean;
    useCataloguePrice?: boolean;
    unit_price: number;
}): { unit_price?: number } {
    return line.isNew && line.useCataloguePrice ? {} : { unit_price: line.unit_price };
}

/** Clearing a new line returns to automatic pricing; it must never mean zero. */
export function stagedOrderItemPriceDecision(text: string, input: {
    isNew?: boolean;
    cataloguePreview?: number | null;
}): {
    unit_price?: number;
    unitPriceText?: string;
    unitPriceInvalid: boolean;
    useCataloguePrice?: boolean;
    pricePending?: boolean;
} {
    if (text.trim() === "") {
        if (input.isNew) {
            return {
                unit_price: input.cataloguePreview ?? 0,
                unitPriceText: undefined,
                unitPriceInvalid: false,
                useCataloguePrice: true,
                pricePending: input.cataloguePreview == null,
            };
        }
        return { unitPriceText: text, unitPriceInvalid: true };
    }
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return { unitPriceText: text, unitPriceInvalid: true };
    return { unit_price: value, unitPriceText: text, unitPriceInvalid: false, useCataloguePrice: false, pricePending: false };
}
