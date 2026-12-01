import type { ReactNode } from "react";
import { SearchAllSalesLink } from "@/components/orders/SearchAllSalesLink";

/** Search the complete server-side list, not just the rows on this page. */
export function DocumentSearchFilters({
    search, setSearch, status, setStatus, start, setStart, end, setEnd,
    dateLabel, placeholder, options, clear,
}: {
    search: string; setSearch: (value: string) => void;
    status: string; setStatus: (value: string) => void;
    start: string; setStart: (value: string) => void;
    end: string; setEnd: (value: string) => void;
    dateLabel: string; placeholder: string; options: ReactNode; clear: () => void;
}) {
    const hasFilters = !!(search || status || start || end);
    return (
        <div className="card card-body space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(15rem,1fr)_11rem_10rem_10rem_auto] xl:items-end">
                <label className="block min-w-0 sm:col-span-2 xl:col-span-1">
                    <span className="mb-1 block text-xs font-semibold text-surface-600">Find a record</span>
                    <input type="search" autoComplete="off" className="input w-full" placeholder={placeholder}
                        value={search} onChange={(e) => setSearch(e.target.value)} />
                </label>
                <label className="block min-w-0">
                    <span className="mb-1 block text-xs font-semibold text-surface-600">Status</span>
                    <select className="input w-full" value={status} onChange={(e) => setStatus(e.target.value)}>{options}</select>
                </label>
                <label className="block min-w-0">
                    <span className="mb-1 block text-xs font-semibold text-surface-600">{dateLabel} from</span>
                    <input type="date" className="input w-full" value={start} max={end || undefined}
                        onChange={(e) => setStart(e.target.value)} />
                </label>
                <label className="block min-w-0">
                    <span className="mb-1 block text-xs font-semibold text-surface-600">{dateLabel} to</span>
                    <input type="date" className="input w-full" value={end} min={start || undefined}
                        onChange={(e) => setEnd(e.target.value)} />
                </label>
                {hasFilters && <button type="button" onClick={clear} className="btn-ghost btn-sm text-danger self-end">Clear filters</button>}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-surface-500">Search by document or order number, customer name, email or phone within your access. Dates filter {dateLabel.toLowerCase()}.</p><SearchAllSalesLink search={search} /></div>
        </div>
    );
}
