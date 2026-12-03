/** Keep native currencies separate: these are not reporting-currency totals. */
export function balanceTotalsByCurrency(rows: ReadonlyArray<{ currency_code: string | null; balance: number }>) {
    const totals = new Map<string, number>();
    for (const row of rows) {
        const currency = row.currency_code?.trim().toUpperCase() || "Unknown currency";
        totals.set(currency, (totals.get(currency) ?? 0) + row.balance);
    }
    return [...totals.entries()];
}
