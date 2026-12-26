import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { customersApi, type CustomerDirectoryFilters, type CustomerDirectoryRow } from "@/api/customers";
import { useCustomerSearchTerm } from "@/hooks/useCustomerSearchTerm";
import { usePermissions } from "@/hooks/usePermissions";
import { useToastStore } from "@/store/toast.store";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import type { ApiError } from "@/types";

const sources: Record<string, { label: string; color: string }> = {
    "walk-in": { label: "Walk-in", color: "bg-warning-light text-warning-dark" },
    whatsapp: { label: "WhatsApp", color: "bg-success-light text-success-dark" },
    messenger: { label: "Messenger", color: "bg-info-light text-info" },
    instagram: { label: "Instagram", color: "bg-accent-100 text-accent-700" },
    facebook: { label: "Facebook", color: "bg-info-light text-info" },
    tiktok: { label: "TikTok", color: "bg-surface-100 text-surface-800" },
    chat: { label: "Chat", color: "bg-success-light text-success-dark" },
    web: { label: "Web", color: "bg-info-light text-info" },
    quotation: { label: "Quotation", color: "bg-brand-100 text-brand-700" },
    registered: { label: "Registered", color: "bg-surface-100 text-surface-700" },
    saved: { label: "Saved", color: "bg-surface-100 text-surface-700" },
};
const formatCount = (n: number) => n.toLocaleString("en-KE");
const formatDate = (date: string | null) => date ? new Date(date).toLocaleDateString("en-KE", { dateStyle: "medium" }) : "—";
function flag(code: string | null) {
    return code && /^[A-Z]{2}$/.test(code) ? String.fromCodePoint(...[...code].map(c => 127397 + c.charCodeAt(0))) : "";
}

function SourceLabels({ values }: { values: string[] }) {
    const visible = values.length > 1 ? values.filter(value => value !== "saved") : values;
    return <div className="flex flex-wrap gap-1.5">
        {visible.map(value => <span key={value} className={`rounded-full px-2.5 py-1 text-2xs font-medium ${sources[value]?.color ?? "bg-surface-100 text-surface-700"}`}>
            {sources[value]?.label ?? value}
        </span>)}
    </div>;
}

function ProfileModal({ contact, onClose }: { contact: CustomerDirectoryRow; onClose: () => void }) {
    const [first, ...rest] = (contact.name ?? "").trim().split(/\s+/);
    const [firstName, setFirstName] = useState(first);
    const [lastName, setLastName] = useState(rest.join(" "));
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const toast = useToastStore();
    const mutation = useMutation({
        mutationFn: () => customersApi.createDirectoryProfile({ phone: contact.phone!, first_name: firstName.trim(), last_name: lastName.trim() }),
        onSuccess: async result => {
            await queryClient.invalidateQueries({ queryKey: ["customers"] });
            toast.success(result.created ? "Customer profile created" : "Opened existing customer profile");
            onClose();
            navigate(`/sales/customers/${result.customer_id}`);
        },
        onError: (error: ApiError) => toast.error(error.message),
    });
    return <Modal open title="Create customer profile" size="sm" onClose={onClose}>
        <form className="space-y-4 p-5" onSubmit={event => { event.preventDefault(); if (firstName.trim() && !mutation.isPending) mutation.mutate(); }}>
            <p className="text-sm text-surface-600">Save this enquiry contact as a customer profile for future orders.</p>
            <label className="block text-sm font-medium">Phone<input className="input mt-1 w-full" value={contact.phone ?? ""} readOnly /></label>
            <label className="block text-sm font-medium">First name<input className="input mt-1 w-full" value={firstName} onChange={event => setFirstName(event.target.value)} required maxLength={100} /></label>
            <label className="block text-sm font-medium">Last name<input className="input mt-1 w-full" value={lastName} onChange={event => setLastName(event.target.value)} maxLength={100} /></label>
            <div className="flex justify-end gap-2"><button type="button" onClick={onClose} className="btn-secondary">Cancel</button><button type="submit" className="btn-primary" disabled={!firstName.trim() || mutation.isPending}>{mutation.isPending ? "Saving…" : "Create profile"}</button></div>
        </form>
    </Modal>;
}

export default function CustomerDirectoryView({ onRecords, onNew, onExport }: { onRecords: () => void; onNew?: () => void; onExport?: () => void }) {
    const [searchInput, setSearchInput] = useState("");
    const searchTerm = useCustomerSearchTerm(searchInput);
    const [filters, setFilters] = useState<CustomerDirectoryFilters>({ page: 1, per_page: 25, sort: "newest" });
    const [profile, setProfile] = useState<CustomerDirectoryRow | null>(null);
    const { can } = usePermissions();
    useEffect(() => setFilters(previous => ({ ...previous, search: searchTerm || undefined, page: 1 })), [searchTerm]);
    const query = useQuery({ queryKey: ["customers", "unified-directory", filters], queryFn: () => customersApi.directory(filters), placeholderData: previous => previous });
    const meta = query.data?.meta;
    const summary = query.data?.summary;
    useEffect(() => {
        if (!query.isPlaceholderData && meta && filters.page > meta.last_page) setFilters(previous => ({ ...previous, page: Math.max(1, meta.last_page) }));
    }, [query.isPlaceholderData, meta, filters.page]);
    const update = (change: Partial<CustomerDirectoryFilters>) => setFilters(previous => ({ ...previous, ...change, page: 1 }));
    const setPage = (page: number) => setFilters(previous => ({ ...previous, page }));
    const countLabel = `${filters.search || filters.source || filters.purchase ? "matching" : "total"} contact${meta?.total === 1 ? "" : "s"}`;
    const selection = filters.purchase ?? "all";
    const pageLabel = meta && !query.isPlaceholderData && !query.isError ? `${formatCount(meta.total)} ${countLabel} · Page ${meta.current_page} of ${meta.last_page}` : query.isError ? "Contact count unavailable" : "Loading contact count…";

    return <div className="flex flex-col gap-5 animate-fade-in">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div><h1 className="page-title">Customers</h1><p className="page-subtitle" aria-live="polite">{pageLabel}</p></div>
            <div className="flex flex-wrap gap-2">
                <button className="btn-secondary" onClick={onRecords}>Customer records</button>
                {onExport && <button className="btn-secondary" onClick={onExport}>Export for Google Contacts</button>}
                {onNew && <button className="btn-primary" onClick={onNew}>+ New Customer</button>}
            </div>
        </div>
        <div className="grid grid-cols-3 gap-2 sm:gap-3" aria-label="Purchase filter">
            {([['all', 'All contacts'], ['purchased', 'Purchased'], ['enquiry', 'Enquiry']] as const).map(([value, label]) => <button key={value} aria-pressed={selection === value} onClick={() => update({ purchase: value === 'all' ? undefined : value })} className={`card border px-3 py-3 text-left transition-colors ${selection === value ? 'border-brand-500 bg-brand-50' : 'border-line'}`}>
                <span className="text-xs sm:text-sm font-medium text-surface-600">{label}</span>
                <span className="block mt-1 text-xl sm:text-2xl font-bold tabular-nums text-surface-900">{summary && !query.isPlaceholderData && !query.isError ? formatCount(summary[value === 'all' ? 'total' : value]) : '—'}</span>
            </button>)}
        </div>
        <div className="card flex flex-wrap items-center gap-3 px-4 py-3">
            <input aria-label="Search contacts" className="input input-sm w-full sm:w-64" placeholder="Search name, email, phone…" value={searchInput} onChange={event => setSearchInput(event.target.value)} />
            <select aria-label="Contact source" className="input input-sm flex-1 sm:flex-none sm:w-40" value={filters.source ?? ""} onChange={event => update({ source: event.target.value || undefined })}>
                <option value="">All sources</option>{Object.entries(sources).map(([value, source]) => <option key={value} value={value}>{source.label}</option>)}
            </select>
            <select aria-label="Sort contacts" className="input input-sm flex-1 sm:flex-none sm:w-40 sm:ml-auto" value={filters.sort} onChange={event => update({ sort: event.target.value as CustomerDirectoryFilters["sort"] })}>
                <option value="newest">Recently active</option><option value="oldest">Oldest first</option><option value="name_asc">Name A–Z</option><option value="name_desc">Name Z–A</option>
            </select>
        </div>
        <div className="flex justify-end text-xs text-surface-500" aria-live="polite">{query.data?.neema_sync ? `Neema contacts updated ${formatDate(query.data.neema_sync.synced_at)}` : "Neema contact sync pending"}</div>
        <div className="card p-0 overflow-hidden">
            <div className="hidden md:grid grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-4 px-5 py-3 text-xs font-semibold uppercase text-surface-500 bg-surface-50"><span>Customer</span><span>Source</span><span>Purchase status</span><span>Last purchase</span><span>Last activity</span></div>
            {query.isLoading ? <div className="flex justify-center py-16"><Spinner /></div> : query.isError ? <div className="p-6 text-center text-danger">Unable to load contacts. <button className="text-brand-600 underline" onClick={() => query.refetch()}>Retry</button></div> : !query.data?.data.length ? <p className="py-16 text-center text-surface-500">No matching contacts</p> : <div className="divide-y divide-line" aria-busy={query.isFetching}>
                {query.data.data.map(contact => <div key={contact.directory_key} className="grid grid-cols-1 gap-3 px-4 py-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)] md:gap-4 md:items-center md:px-5">
                    <div className="flex gap-3 min-w-0">
                        <span className="w-9 h-9 rounded-full shrink-0 flex items-center justify-center bg-brand-100 text-brand-700 font-bold text-xs">{contact.shared_phone ? "!" : (contact.name?.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase() || "—")}</span>
                        <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                {contact.customer_records.length === 1 && !contact.shared_phone ? <Link className="font-semibold text-surface-900 hover:text-brand-600 break-words" to={`/sales/customers/${contact.customer_records[0].id}`}>{contact.name || "Unnamed customer"}</Link> : <span className="font-semibold text-surface-900 break-words">{contact.shared_phone ? "Shared phone" : contact.name || "Unnamed contact"}</span>}
                            </div>
                            <p className="mt-1 text-xs text-surface-600 break-all">{flag(contact.country_code)} {contact.phone ?? "No phone on file"}</p>
                            {contact.email && <p className="text-2xs text-surface-400 truncate">{contact.email}</p>}
                            <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-2xs">
                                {contact.customer_records.map(record => <Link key={record.id} to={`/sales/customers/${record.id}`} className="text-brand-600 underline underline-offset-2">{contact.shared_phone ? (record.name || `Customer #${record.id}`) : `#${record.id}`}</Link>)}
                                {!contact.customer_count && contact.phone && !contact.shared_phone && !contact.archived_phone && !contact.sources.includes("registered") && can("customers.create") && <button className="text-brand-600 underline" onClick={() => setProfile(contact)}>Create profile</button>}
                                {!contact.customer_count && contact.sources.includes("registered") && <span className="text-warning-dark">Portal account · review identity</span>}
                                {(contact.shared_phone || contact.archived_phone) && <span className="text-warning-dark">{contact.archived_phone ? "Archived record · review identity" : "Review identity"}</span>}
                            </div>
                        </div>
                    </div>
                    <SourceLabels values={contact.sources} />
                    <div className="flex flex-wrap items-center gap-2"><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${contact.purchases ? 'bg-success-light text-success-dark' : 'bg-warning-light text-warning-dark'}`}>{contact.purchases ? 'Purchased' : 'Enquiry'}</span><span className="text-2xs text-surface-500">{formatCount(contact.purchases)} {contact.purchases === 1 ? 'purchase' : 'purchases'}</span></div>
                    <div className="text-xs text-surface-600"><span className="md:hidden mr-1 text-surface-400">Last purchase</span>{contact.last_order_id && !contact.shared_phone ? <Link className="text-brand-600 underline" to={`/sales/orders/${contact.last_order_id}`}>{contact.last_order_number || `#${contact.last_order_id}`}</Link> : "—"}{contact.last_purchase_at && <span className="block text-2xs mt-1 text-surface-500">{formatDate(contact.last_purchase_at)}</span>}</div>
                    <div className="text-xs text-surface-500"><span className="md:hidden mr-1">Last activity</span>{formatDate(contact.last_seen)}</div>
                </div>)}
            </div>}
            {meta && !query.isError && <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-t border-line px-4 py-3"><p className="text-xs text-surface-500" aria-live="polite">{pageLabel}</p><div className="flex gap-2"><button className="btn-secondary btn-sm" disabled={query.isPlaceholderData || meta.current_page <= 1} onClick={() => setPage(meta.current_page - 1)}>← Prev</button><button className="btn-secondary btn-sm" disabled={query.isPlaceholderData || meta.current_page >= meta.last_page} onClick={() => setPage(meta.current_page + 1)}>Next →</button></div></div>}
        </div>
        {profile && <ProfileModal contact={profile} onClose={() => setProfile(null)} />}
    </div>;
}
