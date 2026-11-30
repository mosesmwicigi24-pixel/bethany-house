export type VariantPriceMode = "inherit" | "custom";

export type VariantPriceDecision =
    | { mode: "inherit" }
    | { mode: "custom"; kes_price: number; clear_sale?: true };

export function hasProductPrice(productPrices: { regular_price: number | string }[]): boolean {
    return productPrices.some((price) => Number(price.regular_price) > 0);
}

/** Legacy parentless products can still enter their starting variant prices. */
export function usesLegacyVariantPrices(mode: VariantPriceMode, productPrices: { regular_price: number | string }[]): boolean {
    return mode === "inherit" && !hasProductPrice(productPrices);
}

type SaleRow = {
    currency_code: string;
    regular_price: number | string;
    sale_price?: number | string | null;
    sale_start_date?: string | null;
    sale_end_date?: string | null;
};

/** Mirror the price row used for a variant decision, including legacy placeholders. */
export function hasVariantPriceSale(variantPrices: SaleRow[], productPrices: SaleRow[], mode: VariantPriceMode): boolean {
    const own = new Map(variantPrices.map((row) => [row.currency_code.toUpperCase(), row]));
    const hasSale = (row: SaleRow) => (row.sale_price != null && Number(row.sale_price) > 0)
        || Boolean(row.sale_start_date || row.sale_end_date);
    if (variantPrices.some((row) => (mode === "custom" || Number(row.regular_price) > 0) && hasSale(row))) return true;
    return productPrices.some((row) => {
        const variant = own.get(row.currency_code.toUpperCase());
        return (!variant || (mode === "inherit" && Number(variant.regular_price) <= 0)) && hasSale(row);
    });
}

/** Parse an intentional price decision without turning a blank input into zero. */
export function variantPriceDecision(input: {
    mode: VariantPriceMode;
    originalMode: VariantPriceMode;
    kesText: string;
    originalKes: number | null;
    hasSale: boolean;
    acknowledgeSaleRemoval: boolean;
}): { decision?: VariantPriceDecision; error?: string } {
    if (input.mode === "inherit") {
        return input.originalMode === "inherit" ? {} : { decision: { mode: "inherit" } };
    }

    const text = input.kesText.trim();
    if (!/^(?:\d+)(?:\.\d{1,2})?$/.test(text)) {
        return { error: "Enter a KES price greater than zero, with up to two decimal places." };
    }
    const kes = Number(text);
    if (!Number.isFinite(kes) || kes <= 0 || kes > 9_999_999_999.99) {
        return { error: "Enter a valid KES price greater than zero." };
    }
    if (input.originalMode === "custom" && input.originalKes !== null && kes === input.originalKes) {
        return {};
    }
    if (input.hasSale && !input.acknowledgeSaleRemoval) {
        return { error: "Confirm that the existing sale price and schedule will be removed." };
    }
    return {
        decision: {
            mode: "custom",
            kes_price: kes,
            ...(input.acknowledgeSaleRemoval ? { clear_sale: true as const } : {}),
        },
    };
}
