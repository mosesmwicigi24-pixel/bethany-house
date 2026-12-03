/**
 * OutstandingBalancesPage.tsx
 *
 * Receivables: POS orders that are part-paid (deposit/partial) with money still
 * owed. Shows total, paid, and the outstanding balance per order.
 *
 * Route: /pos/outstanding-balances   Permission: pos.access
 */

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Fragment } from "react";
import { groupRowsByDate } from "@/lib/dateGrouping";
import { get } from "@/api/client";
import { Spinner } from "@/components/ui/Spinner";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { balanceTotalsByCurrency } from "./balanceCurrencyTotals";

interface BalanceRow {
    id: number;
    order_number: string;
    customer_name: string | null;
    customer_phone: string | null;
    outlet_name: string | null;
    payment_status: string;
    currency_code: string;
    total_amount: number;
    amount_paid: number;
    balance: number;
    balance_due_date: string | null;
    created_at: string | null;
}

interface Paginated {
    data: BalanceRow[];
    current_page: number;
    last_page: number;
    total: number;
}

const fmt = (n: number, currency = "KES") =>
    `${currency} ${Number(n).toLocaleString("en-KE", { minimumFractionDigits: 2 })}`;

export default function OutstandingBalancesPage() {
    const [search, setSearch] = useState("");
    const [startDate, setStartDate] = useState("");
    const [endDate, setEndDate] = useState("");
    const debouncedSearch = useDebouncedValue(search.trim());
    const invalidRange = !!(startDate && endDate && startDate > endDate);
    const [page, setPage] = useState(1);
    const perPage = 25;

    const { data, isLoading, isFetching, isPlaceholderData, isError, refetch } = useQuery({
        queryKey: ["pos-outstanding-balances", debouncedSearch, startDate, endDate, page],
        queryFn: () =>
            get<Paginated>("/v1/admin/pos/outstanding-balances", {
                params: {
                    ...(debouncedSearch ? { search: debouncedSearch } : {}),
                    ...(startDate ? { start_date: startDate } : {}),
                    ...(endDate ? { end_date: endDate } : {}),
                    page: String(page),
                    per_page: String(perPage),
                },
            }),
        placeholderData: (prev) => prev,
        enabled: !invalidRange,
    });

    const rows = data?.data ?? [];
    const lastPage = data?.last_page ?? 1;
    const updating = isLoading || isPlaceholderData || search.trim() !== debouncedSearch;

    // Grouped by the day the sale was made — Today first, then Yesterday, then
    // dated sections — with each day's outstanding total on the header, summed
    // per currency (adding KES to USD would make a number that means nothing).
    const groups = groupRowsByDate(rows, (r) => r.created_at ?? "");
    const dayOwed = (items: BalanceRow[]) => {
        return balanceTotalsByCurrency(items)
            .map(([c, v]) => fmt(v, c))
            .join(" · ");
    };

    return (
        <div className="flex flex-col h-full min-w-0 overflow-hidden">
            {/* Header */}
            <div className="px-4 sm:px-6 pt-5 pb-4 border-b border-line">
                <div className="flex items-start justify-between gap-4 flex-wrap">
                    <div>
                        <h1 className="text-lg sm:text-xl font-bold text-surface-900">Outstanding Balances</h1>
                        <p className="text-xs text-surface-400 mt-0.5">
                            Part-paid POS orders with money still owed
                        </p>
                    </div>
                    <label className="block w-full sm:w-80">
                        <span className="mb-1 block text-xs font-semibold text-surface-600">Find an outstanding sale</span>
                        <input type="search" autoComplete="off" value={search}
                            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                            placeholder="Order, receipt, customer…" className="input w-full" />
                    </label>
                    <label className="block min-w-[145px] flex-1 sm:flex-none">
                        <span className="mb-1 block text-xs font-semibold text-surface-600">Order date from</span>
                        <input type="date" className="input w-full" value={startDate} max={endDate || undefined}
                            onChange={(e) => { setStartDate(e.target.value); setPage(1); }} />
                    </label>
                    <label className="block min-w-[145px] flex-1 sm:flex-none">
                        <span className="mb-1 block text-xs font-semibold text-surface-600">Order date to</span>
                        <input type="date" className="input w-full" value={endDate} min={startDate || undefined}
                            onChange={(e) => { setEndDate(e.target.value); setPage(1); }} />
                    </label>
                </div>
                <p className="mt-2 text-xs text-surface-500">Search by document or order number, customer email, phone or payment reference within your access. Dates refer to when a part-paid POS order was created.</p>
                {(search || startDate || endDate) && <button type="button" className="mt-2 text-xs text-brand-600 hover:underline" onClick={() => { setSearch(""); setStartDate(""); setEndDate(""); setPage(1); }}>Clear filters</button>}
                {invalidRange && <p role="alert" className="mt-2 text-sm text-danger">The start date must be on or before the end date.</p>}
                {!invalidRange && (updating || isFetching) && <p role="status" className="mt-2 text-xs text-surface-500">Updating balances…</p>}
            </div>

            {/* Body */}
            <div className="flex-1 overflow-auto p-4 sm:p-6">
                {invalidRange ? null : updating ? (
                    <div className="flex justify-center py-16"><Spinner /></div>
                ) : isError ? (
                    <p role="alert" className="text-center text-danger py-16">Failed to load outstanding balances. <button type="button" className="underline" onClick={() => void refetch()}>Try again</button></p>
                ) : rows.length === 0 ? (
                    <p className="text-center text-surface-400 py-16">{search || startDate || endDate ? "No outstanding balances match these filters. Try another search or clear the filters." : "No outstanding balances."}</p>
                ) : (
                    <div className="overflow-x-auto rounded-xl border border-line">
                        <table className="w-full text-sm">
                            <thead className="bg-surface-50 text-surface-500 text-xs">
                                <tr>
                                    <th className="text-left font-medium px-4 py-2.5">Order</th>
                                    <th className="text-left font-medium px-4 py-2.5">Customer</th>
                                    <th className="text-left font-medium px-4 py-2.5">Outlet</th>
                                    <th className="text-right font-medium px-4 py-2.5">Total</th>
                                    <th className="text-right font-medium px-4 py-2.5">Paid</th>
                                    <th className="text-right font-medium px-4 py-2.5">Balance</th>
                                    <th className="text-left font-medium px-4 py-2.5">Due</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-line">
                                {groups.map((group) => (
                                    <Fragment key={group.key}>
                                        <tr className="bg-surface-50/90 border-t border-line">
                                            <td colSpan={4} className="px-4 py-2 text-2xs font-semibold text-surface-500 uppercase tracking-wide">
                                                {group.label}
                                                <span className="ml-2 font-normal text-surface-400 normal-case tracking-normal">
                                                    · {group.items.length} {group.items.length === 1 ? "order" : "orders"}
                                                </span>
                                            </td>
                                            <td colSpan={3} className="px-4 py-2 text-right text-2xs font-semibold text-danger tabular-nums">
                                                {dayOwed(group.items)} outstanding
                                            </td>
                                        </tr>
                                        {group.items.map((r) => (
                                    <tr key={r.id} className="hover:bg-surface-50">
                                        <td className="px-4 py-2.5 font-medium text-surface-900">{r.order_number}</td>
                                        <td className="px-4 py-2.5 text-surface-600">
                                            {r.customer_name ?? "—"}
                                            {r.customer_phone
                                                ? <span className="block text-2xs text-surface-400">{r.customer_phone}</span>
                                                : null}
                                        </td>
                                        <td className="px-4 py-2.5 text-surface-500">{r.outlet_name ?? "—"}</td>
                                        <td className="px-4 py-2.5 text-right text-surface-600">{fmt(r.total_amount, r.currency_code)}</td>
                                        <td className="px-4 py-2.5 text-right text-success-dark">{fmt(r.amount_paid, r.currency_code)}</td>
                                        <td className="px-4 py-2.5 text-right font-semibold text-danger">{fmt(r.balance, r.currency_code)}</td>
                                        <td className="px-4 py-2.5 text-surface-500">{r.balance_due_date ?? "—"}</td>
                                    </tr>
                                        ))}
                                    </Fragment>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}

                {!invalidRange && !updating && !isError && rows.length > 0 && (
                    <div className="flex items-center justify-between mt-4 text-xs text-surface-500">
                        <span>Owed on this page: <strong className="text-danger">{dayOwed(rows)}</strong></span>
                        <div className="flex items-center gap-2">
                            <button
                                disabled={page <= 1}
                                onClick={() => setPage((p) => p - 1)}
                                className="btn-ghost px-2 py-1 disabled:opacity-40 disabled:cursor-not-allowed">
                                Prev
                            </button>
                            <span>Page {page} / {lastPage}</span>
                            <button
                                disabled={page >= lastPage}
                                onClick={() => setPage((p) => p + 1)}
                                className="btn-ghost px-2 py-1 disabled:opacity-40 disabled:cursor-not-allowed">
                                Next
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
