import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ordersApi, type Order, type PendingQueueRow } from "@/api/orders";
import { quotationApi, type Quotation } from "@/api/quotations";
import { customersApi } from "@/api/customers";
import { INTEREST_CART_STATUS_LABELS, interestCartsApi } from "@/api/interestCarts";
import { isSearchableCustomerTerm } from "@/hooks/useCustomerSearchTerm";
import { invoiceApi, type Invoice } from "@/api/invoices";
import { usePermissions } from "@/hooks/usePermissions";
import { useAuthStore } from "@/store/auth.store";
import { pendingSourceLabel } from "./pendingSourceLabel";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";

const PAGE_SIZE = 10;
type Channel = "till" | "web" | "chat" | "quoted";
type OrderSectionConfig = { key: Channel | "all"; label: string; tone: string };
const channels: OrderSectionConfig[] = [
    { key: "till", label: "Till sale", tone: "bg-amber-50 text-amber-800" },
    { key: "web", label: "Web order", tone: "bg-blue-50 text-blue-800" },
    { key: "chat", label: "Chat order", tone: "bg-emerald-50 text-emerald-800" },
    { key: "quoted", label: "Quoted sale", tone: "bg-violet-50 text-violet-800" },
];

function Badge({ label, tone }: { label: string; tone: string }) {
    return <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-bold ${tone}`}>{label}</span>;
}
function date(value?: string | null) {
    if (!value) return "";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" });
}
function amount(value: number | string | null | undefined, currency?: string | null) {
    if (value == null || !currency || !Number.isFinite(Number(value))) return "";
    return `${currency} ${Number(value).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function Row({ label, tone, number, customer, phone, info, href, search }: {
    label: string; tone: string; number: string; customer?: string | null; phone?: string | null; info?: string;
    href: string; search?: string;
}) {
    // Contacts are displayed as returned by the scoped API, including any server mask.
    const showPhone = phone && phone.trim() !== customer?.trim();
    return <Link to={href} state={search ? { salesSearch: search } : undefined}
        className="block space-y-1.5 px-4 py-4 transition-colors hover:bg-brand-50/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-600">
        <div className="flex items-center justify-between gap-3">
            <Badge label={label} tone={tone} /><span aria-hidden="true" className="shrink-0 text-brand-600">→</span>
        </div>
        <div className="break-words font-semibold text-surface-900">{number}</div>
        {(customer || showPhone) && <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-sm text-surface-600">
            {customer && <span className="break-words">{customer}</span>}
            {showPhone && <span className="break-words tabular-nums">{phone}</span>}
        </div>}
        {info && <div className="break-words text-xs text-surface-500">{info}</div>}
    </Link>;
}
function Panel({ title, count, page, lastPage, setPage, loading, error, retry, note, children }: {
    title: string; count?: number; page: number; lastPage: number; setPage: (n: number) => void;
    loading: boolean; error: boolean; retry: () => void; note?: string; children: React.ReactNode;
}) {
    return <section className="overflow-hidden rounded-2xl border border-line bg-white shadow-sm" aria-label={title}>
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
            <h2 className="font-semibold text-surface-900">{title}</h2>
            {!loading && !error && count != null && <span className="text-xs font-medium text-surface-500">{count.toLocaleString()} {count === 1 ? "match" : "matches"}</span>}
        </div>
        {loading ? <p role="status" className="px-5 py-5 text-sm text-surface-500">Searching {title.toLowerCase()}…</p>
            : error ? <p role="alert" className="px-5 py-5 text-sm text-danger">Could not search {title.toLowerCase()}. <button type="button" className="font-semibold underline" onClick={retry}>Try again</button></p>
            : count === 0 ? <p className="px-5 py-5 text-sm text-surface-500">No matches in this section.</p>
            : <div className="divide-y divide-line">{children}</div>}
        {!loading && !error && note && <p className="border-t border-line px-5 py-3 text-xs text-surface-600">{note}</p>}
        {!loading && !error && lastPage > 1 && <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3 text-xs text-surface-600">
            <span>Page {page} of {lastPage}</span>
            <div className="flex gap-2"><button type="button" className="btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button><button type="button" className="btn-secondary btn-sm" disabled={page >= lastPage} onClick={() => setPage(page + 1)}>Next</button></div>
        </div>}
    </section>;
}
function OrderSection({ query, channel, userId }: { query: string; channel: OrderSectionConfig; userId: number }) {
    const [page, setPage] = useState(1);
    const result = useQuery({ queryKey: ["unified-sales-orders", userId, channel.key, query, page], queryFn: () => ordersApi.list({ search: query, ...(channel.key === "all" ? {} : { sales_channel: channel.key }), page, per_page: PAGE_SIZE }) });
    const rows = result.data?.data ?? [];
    const meta = result.data?.meta;
    const describe = (o: Order) => [date(o.created_at), o.status?.replace(/_/g, " "), amount(o.total_amount, o.currency_code)].filter(Boolean).join(" · ");
    return <Panel title={channel.key === "all" ? "All matching orders" : `${channel.label}s`} count={meta?.total ?? (result.data ? rows.length : undefined)} page={page} lastPage={meta?.last_page ?? 1} setPage={setPage} loading={result.isFetching} error={result.isError || (!!result.data && !meta)} retry={() => void result.refetch()} note={channel.key === "all" ? "Includes orders also listed by channel above, plus any without a recognised channel." : undefined}>
        {rows.map(o => <Row key={o.id} label={channel.key === "all" && !o.sales_bucket && !o.order_type && !o.source_channel ? "Order · source not specified" : channel.label} tone={channel.tone} number={o.order_number} customer={o.customer_name || o.customer_phone || o.customer_email} phone={o.customer_phone} info={describe(o)} href={`/sales/orders/${o.id}`} />)}
    </Panel>;
}
function PendingSection({ query, userId }: { query: string; userId: number }) {
    const [page, setPage] = useState(1);
    const result = useQuery({ queryKey: ["unified-sales-pending", userId, query], queryFn: () => ordersApi.pendingQueue({ search: query }) });
    const rows = result.data?.rows ?? [];
    const total = result.data?.matches.total_count;
    const shown = result.data?.matches.shown_count ?? rows.length;
    const note = total != null && total > shown ? `Showing the top ${shown} of ${total} pending matches by priority. Narrow your search to see other matches.` : "Pending is a status: an order may also appear in its sales channel above.";
    const name = (o: PendingQueueRow) => [o.customer_first_name, o.customer_last_name].filter(Boolean).join(" ") || o.customer_phone || o.customer_email;
    return <Panel title="Pending queue" count={total} page={page} lastPage={Math.max(1, Math.ceil(rows.length / PAGE_SIZE))} setPage={setPage} loading={result.isFetching} error={result.isError} retry={() => void result.refetch()} note={note}>
        {rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(o => <Row key={o.id} label={pendingSourceLabel(o.source)} tone="bg-amber-50 text-amber-800" number={o.order_number} customer={name(o)} phone={o.customer_phone} info={[date(o.created_at), amount(o.total_amount, o.currency_code)].filter(Boolean).join(" · ")} href={`/sales/orders/${o.id}`} />)}
    </Panel>;
}
function QuotationSection({ query, userId }: { query: string; userId: number }) {
    const [page, setPage] = useState(1);
    const result = useQuery({ queryKey: ["unified-sales-quotes", userId, query, page], queryFn: () => quotationApi.list({ search: query, page, per_page: PAGE_SIZE }) });
    const rows = result.data?.data ?? [];
    const customer = (q: Quotation) => [q.customer_first_name, q.customer_last_name].filter(Boolean).join(" ") || q.customer_phone || q.customer_email;
    return <Panel title="Quotations" count={result.data?.total} page={page} lastPage={result.data?.last_page ?? 1} setPage={setPage} loading={result.isFetching} error={result.isError} retry={() => void result.refetch()}>
        {rows.map(q => <Row key={q.id} label="Quotation" tone="bg-violet-50 text-violet-800" number={q.quote_number || "Draft quotation"} customer={customer(q)} phone={q.customer_phone} info={[date(q.created_at), q.status, amount(q.total_amount, q.currency_code)].filter(Boolean).join(" · ")} href="/sales/quotations" search={q.quote_number || query} />)}
    </Panel>;
}
function InvoiceSection({ query, userId }: { query: string; userId: number }) {
    const [page, setPage] = useState(1);
    const result = useQuery({ queryKey: ["unified-sales-invoices", userId, query, page], queryFn: () => invoiceApi.list({ search: query, page, per_page: PAGE_SIZE }) });
    const rows = result.data?.data ?? [];
    return <Panel title="Invoices" count={result.data?.total} page={page} lastPage={result.data?.last_page ?? 1} setPage={setPage} loading={result.isFetching} error={result.isError} retry={() => void result.refetch()}>
        {rows.map((i: Invoice) => <Row key={i.id} label="Invoice" tone="bg-blue-50 text-blue-800" number={i.invoice_number} customer={i.customer_name} info={[date(i.issued_at), i.doc_status, amount(i.amount, i.currency_code)].filter(Boolean).join(" · ")} href="/sales/invoices" search={i.invoice_number} />)}
    </Panel>;
}
function savedCartCodes(term: string) {
    if (/^BH-[A-Z0-9][A-Z0-9_-]{2,36}$/i.test(term)) return [term.toUpperCase()];

    // Staff can paste the whole WhatsApp handoff. Search only for its code.
    return Array.from(new Set(
        Array.from(term.matchAll(/\bcart\s+(BH-[A-Z0-9][A-Z0-9_-]{2,36})(?![A-Z0-9_-])/gi),
            match => match[1].toUpperCase()),
    ));
}

function InterestCartSection({ query, userId }: { query: string; userId: number }) {
    const [page, setPage] = useState(1);
    const result = useQuery({
        queryKey: ["unified-sales-interest-carts", userId, query, page],
        queryFn: () => interestCartsApi.list({ q: query, page, per_page: PAGE_SIZE }),
    });
    return <Panel title="Saved carts" count={result.data?.total}
        page={page} lastPage={result.data?.last_page ?? 1} setPage={setPage}
        loading={result.isFetching} error={result.isError} retry={() => void result.refetch()}>
        {result.data?.data.map(cart => <Row
            key={cart.id} label="Saved cart" tone="bg-emerald-50 text-emerald-800"
            number={cart.token} customer={cart.name} phone={cart.phone}
            info={[
                INTEREST_CART_STATUS_LABELS[cart.status] ?? cart.status,
                cart.order_ref ? `Linked order ${cart.order_ref}` : "No order linked",
                date(cart.updated_at),
            ].filter(Boolean).join(" · ")}
            href="/sales/interest-carts" search={cart.token}
        />)}
    </Panel>;
}

function CustomerSection({ query, userId }: { query: string; userId: number }) {
    const [page, setPage] = useState(1);
    const result = useQuery({
        queryKey: ["unified-sales-customers", userId, query, page],
        queryFn: () => customersApi.list({ search: query, page, per_page: PAGE_SIZE }),
        retry: false,
    });
    const data = result.data;
    return <Panel title="Customers" count={data?.total ?? data?.meta?.total}
        page={page} lastPage={data?.last_page ?? data?.meta?.last_page ?? 1} setPage={setPage}
        loading={result.isFetching} error={result.isError} retry={() => void result.refetch()}>
        {data?.data.map(customer => {
            const name = [customer.first_name, customer.last_name].filter(Boolean).join(" ")
                || [customer.user?.first_name, customer.user?.last_name].filter(Boolean).join(" ");
            return <Row key={customer.id} label="Customer" tone="bg-blue-50 text-blue-800"
                number={name || customer.customer_number} phone={customer.phone || customer.user?.phone}
                info={name ? customer.customer_number : undefined} href={`/sales/customers/${customer.id}`} />;
        })}
    </Panel>;
}

export default function SalesSearchPage() {
    const location = useLocation();
    const initialSearch = typeof location.state?.salesSearch === "string" ? location.state.salesSearch : "";
    const [search, setSearch] = useState(initialSearch);
    const typedQuery = search.trim();
    const settledQuery = useDebouncedValue(typedQuery);
    const [cartCode, secondCartCode] = savedCartCodes(settledQuery);
    const query = cartCode ?? settledQuery;
    const { can } = usePermissions();
    const userId = useAuthStore(s => s.user?.id);
    const canOrders = can("orders.view");
    const canQuotes = can("quotations.view");
    const canCustomers = can("customers.view");
    const showCarts = canOrders && query.length <= 60;
    const showCustomers = canCustomers && !cartCode && isSearchableCustomerTerm(query);
    const ready = !!userId && typedQuery.length >= 3 && settledQuery === typedQuery;
    return <div className="mx-auto max-w-6xl space-y-5">
        <div><p className="mb-1 text-xs font-bold uppercase tracking-wider text-brand-600">Sales · Search across the hub</p><h1 className="page-title">Find a sale</h1><p className="page-subtitle">Find saved carts, customers, orders and documents within your access.</p></div>
        <div className="card card-body space-y-2">
            <label htmlFor="all-sales-search" className="block text-sm font-semibold text-surface-800">Search across sales</label>
            <input id="all-sales-search" type="search" autoComplete="off" className="input w-full" value={search} onChange={e => setSearch(e.target.value)} placeholder="Cart code, customer, order or payment reference" />
            <p className="text-xs text-surface-500">Paste a BH cart code or its WhatsApp handoff message. For other searches, enter at least 3 characters. Results depend on your access.</p>
        </div>
        {!ready ? <p role="status" className="px-1 py-4 text-sm text-surface-500">{typedQuery.length < 3 ? "Enter at least 3 characters to search." : "Updating search…"}</p>
            : secondCartCode ? <p role="status" className="px-1 py-4 text-sm text-surface-600">This message has more than one cart code. Enter one code to find its cart.</p>
            : <div key={`${userId}-${query}`} className="grid gap-4 lg:grid-cols-2">
                {showCarts && cartCode && <InterestCartSection query={query} userId={userId!} />}
                {canOrders && channels.map(channel => <OrderSection key={channel.key} query={query} channel={channel} userId={userId!} />)}
                {canOrders && <OrderSection query={query} channel={{ key: "all", label: "Order", tone: "bg-surface-100 text-surface-700" }} userId={userId!} />}
                {canOrders && <PendingSection query={query} userId={userId!} />}
                {canQuotes && <QuotationSection query={query} userId={userId!} />}
                {canOrders && <InvoiceSection query={query} userId={userId!} />}
                {showCustomers && <CustomerSection query={query} userId={userId!} />}
                {showCarts && !cartCode && <InterestCartSection query={query} userId={userId!} />}
            </div>}
    </div>;
}
