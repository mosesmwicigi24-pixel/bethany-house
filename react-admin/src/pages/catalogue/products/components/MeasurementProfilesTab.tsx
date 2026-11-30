import { useEffect, useState } from "react";
import { put } from "@/api/client";
import { productsApi } from "@/api/products";
import { useToastStore } from "@/store/toast.store";
import type { ApiError } from "@/types";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";

export type MeasurementField = { name: string; unit?: string | null; required: boolean };
export type ProfileName = "men" | "ladies";
type Profiles = Record<ProfileName, MeasurementField[] | null>;
type Versions = Record<ProfileName, string>;
type SheetState = { saved: MeasurementField[] | null; draft: MeasurementField[]; version: string | null };
type SheetStates = Record<ProfileName, SheetState>;
type SaveResponse = { profile: ProfileName; fields: MeasurementField[]; version: string; measurement_profiles: Profiles; measurement_profile_versions: Versions };

const LABEL: Record<ProfileName, string> = { men: "Men", ladies: "Ladies" };
const PRESETS: Record<ProfileName, string[]> = {
    men: ["Neck", "Shoulders", "Sleeves", "Wrist", "Arm Hole", "Upper Arm", "Chest", "Stomach", "Shirt Length", "Full Length"],
    ladies: ["Neck", "Shoulders", "Sleeves", "Wrist", "Arm Hole", "Upper Arm", "Bodice", "Waist", "Hips", "Blouse Length", "Full Length"],
};
const QUICK_ADD = ["Neck", "Shoulders", "Sleeves", "Wrist", "Arm Hole", "Upper Arm", "Chest", "Bodice", "Stomach", "Waist", "Hips", "Shirt Length", "Blouse Length", "Full Length", "Inseam", "Thigh", "Height"];

function clone(fields: MeasurementField[]): MeasurementField[] {
    return fields.map((field) => ({ name: field.name, unit: field.unit ?? "", required: field.required }));
}
function defaults(profile: ProfileName): MeasurementField[] {
    return PRESETS[profile].map((name) => ({ name, unit: "Inches", required: true }));
}
function initialSheet(profile: ProfileName, profiles: Profiles | null | undefined, versions: Partial<Versions> | undefined): SheetState {
    const saved = profiles?.[profile];
    return { saved: Array.isArray(saved) ? clone(saved) : null, draft: Array.isArray(saved) ? clone(saved) : defaults(profile), version: versions?.[profile] ?? null };
}
function same(a: MeasurementField[], b: MeasurementField[]): boolean {
    return JSON.stringify(clone(a)) === JSON.stringify(clone(b));
}

/** Small purpose-drawn symbols for the area being measured. The text label remains the accessible name. */
function MeasurementIcon({ name, className = "" }: { name: string; className?: string }) {
    const key = name.toLowerCase();
    let path = <><path d="M5 8.5h14v7H5z"/><path d="M8 8.5v3M11 8.5v2M14 8.5v3M17 8.5v2"/></>;
    if (/neck/.test(key)) path = <><path d="M8 4.5c.1 2.6 1.5 4.2 4 4.2s3.9-1.6 4-4.2"/><path d="M5 12c1.6-1.1 4.1-1.7 7-1.7s5.4.6 7 1.7v4c-1.6 1.1-4.1 1.7-7 1.7s-5.4-.6-7-1.7z"/><path d="M7 14h10" strokeDasharray="2 2"/></>;
    else if (/sleeve|wrist|upper arm|arm hole/.test(key)) path = <><path d="M6 5.5 10 4l4 2.5 4 8-4 2-3-5-2 8H5l1-8-2-3z"/><path d="m11.5 9.5 3.5-1.7M12.5 12l3.5-1.7" strokeDasharray="2 2"/></>;
    else if (/shoulder/.test(key)) path = <><path d="m4 9 4-3 4 1.5L16 6l4 3M5 9v8M19 9v8"/><path d="M5 11.5h14M6 10l-1 1.5L6 13M18 10l1 1.5-1 1.5"/></>;
    else if (/length|height|inseam/.test(key)) path = <><path d="M8 4h8v16H8zM10 7h3M10 10h2M10 13h3M10 16h2"/><path d="M5 5v14M3.8 6.5 5 5l1.2 1.5M3.8 17.5 5 19l1.2-1.5"/></>;
    else if (/chest|bodice|waist|stomach|hip|thigh/.test(key)) path = <><path d="M8 4.5 5.5 7l1.3 3v7.5c2.8 1.7 7.6 1.7 10.4 0V10l1.3-3L16 4.5l-2.2 1.4h-3.6z"/><path d="M6.7 13h10.6" strokeDasharray="2 2"/><path d="M5.5 12.2v1.6M18.5 12.2v1.6"/></>;
    return <svg aria-hidden="true" className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{path}</svg>;
}

export default function MeasurementProfilesTab({ productId, profiles, versions, legacyFields, canEdit, onDirtyChange }: {
    productId: number | null;
    profiles: Profiles | null | undefined;
    versions: Partial<Versions> | undefined;
    legacyFields: MeasurementField[];
    canEdit: boolean;
    onDirtyChange: (dirty: boolean) => void;
}) {
    const toast = useToastStore();
    const [active, setActive] = useState<ProfileName>("men");
    const [sheets, setSheets] = useState<SheetStates>(() => ({ men: initialSheet("men", profiles, versions), ladies: initialSheet("ladies", profiles, versions) }));
    const [saving, setSaving] = useState<ProfileName | null>(null);
    const [customFields, setCustomFields] = useState<Record<ProfileName, { name: string; unit: string; required: boolean }>>({
        men: { name: "", unit: "Inches", required: true },
        ladies: { name: "", unit: "Inches", required: true },
    });
    const [message, setMessage] = useState<string | null>(null);
    const [conflict, setConflict] = useState<ProfileName | null>(null);
    const [latest, setLatest] = useState<{ profile: ProfileName; fields: MeasurementField[] | null; version: string } | null>(null);
    const [loadingLatest, setLoadingLatest] = useState(false);
    const sheet = sheets[active];
    const custom = customFields[active];
    const dirty = (profile: ProfileName) => sheets[profile].saved === null || !same(sheets[profile].draft, sheets[profile].saved!);
    const anyDirty = (sheets.men.saved !== null && !same(sheets.men.draft, sheets.men.saved)) || (sheets.ladies.saved !== null && !same(sheets.ladies.draft, sheets.ladies.saved)) || (sheets.men.saved === null && !same(sheets.men.draft, defaults("men"))) || (sheets.ladies.saved === null && !same(sheets.ladies.draft, defaults("ladies"))) || !!customFields.men.name.trim() || !!customFields.ladies.name.trim();

    useUnsavedGuard(anyDirty, "You have unsaved measurement changes. Leave without saving?");
    useEffect(() => { onDirtyChange(anyDirty); }, [anyDirty, onDirtyChange]);

    const setDraft = (profile: ProfileName, update: (fields: MeasurementField[]) => MeasurementField[]) => {
        setSheets((current) => ({ ...current, [profile]: { ...current[profile], draft: update(current[profile].draft) } }));
        setMessage(null);
    };
    const update = (index: number, patch: Partial<MeasurementField>) => setDraft(active, (fields) => fields.map((f, i) => i === index ? { ...f, ...patch } : f));
    const updateCustom = (patch: Partial<{ name: string; unit: string; required: boolean }>) => setCustomFields((state) => ({ ...state, [active]: { ...state[active], ...patch } }));
    const add = (name: string, unit = "Inches", required = true) => {
        const clean = name.trim();
        if (!clean) { setMessage("Enter a measurement name."); return; }
        if (clean.toLowerCase().replace(/[^a-z]/g, "") === "gender") { setMessage("Gender is reserved for the sheet selection. Choose a different measurement name."); return; }
        if (sheet.draft.length >= 30) { setMessage("A sheet can contain up to 30 measurements."); return; }
        if (sheet.draft.some((f) => f.name.trim().toLowerCase() === clean.toLowerCase())) { setMessage(`${clean} is already on this sheet.`); return; }
        setDraft(active, (fields) => [...fields, { name: clean, unit: unit.trim(), required }]);
        setCustomFields((state) => ({ ...state, [active]: { name: "", unit: "Inches", required: true } }));
    };
    const save = async () => {
        if (!productId || !canEdit || saving || !sheet.version) return;
        const current = active;
        if (custom.name.trim()) { setMessage("Add the custom measurement to the sheet before saving."); return; }
        const fields = clone(sheet.draft).map((f) => ({ ...f, name: f.name.trim(), unit: (f.unit ?? "").trim() }));
        if (fields.some((f) => !f.name)) { setMessage("Every measurement needs a name before saving."); return; }
        if (fields.some((f) => f.name.toLowerCase().replace(/[^a-z]/g, "") === "gender")) { setMessage("Gender is reserved for the sheet selection. Choose a different measurement name."); return; }
        const names = fields.map((f) => f.name.toLowerCase());
        if (new Set(names).size !== names.length) { setMessage("Each measurement name must be unique on this sheet."); return; }
        setSaving(current); setMessage(null); setConflict(null); setLatest(null);
        try {
            const result = await put<SaveResponse>(`/v1/admin/products/${productId}/measurement-profiles/${current}`, { fields, expected_version: sheet.version });
            setSheets((state) => ({ ...state, [current]: { saved: clone(result.fields), draft: clone(result.fields), version: result.version } }));
            setMessage(`${LABEL[current]} measurements saved.`);
            toast.success(`${LABEL[current]} measurements saved.`);
        } catch (error) {
            const e = error as ApiError;
            if (e.status === 409) { setConflict(current); setMessage(`${LABEL[current]} measurements changed elsewhere. Your draft is still here. Review the latest saved sheet before trying again.`); }
            else setMessage(e.message || "Could not save this sheet. Your changes are still here; please try again.");
        } finally { setSaving(null); }
    };
    const reviewLatest = async () => {
        if (!productId || !conflict) return;
        setLoadingLatest(true);
        try {
            const result = await productsApi.get(productId);
            const p = result.product as typeof result.product & { measurement_profiles?: Profiles | null; measurement_profile_versions?: Partial<Versions> };
            const version = p.measurement_profile_versions?.[conflict];
            if (!version) throw new Error("The latest sheet could not be loaded.");
            setLatest({ profile: conflict, fields: p.measurement_profiles?.[conflict] ?? null, version });
        } catch { setMessage("The latest sheet could not be loaded. Your draft is still here; please try again."); }
        finally { setLoadingLatest(false); }
    };
    const applyLatest = (keepDraft: boolean) => {
        if (!latest) return;
        const { profile, fields, version } = latest;
        setSheets((state) => ({ ...state, [profile]: { saved: fields ? clone(fields) : null, draft: keepDraft ? state[profile].draft : fields ? clone(fields) : defaults(profile), version } }));
        setMessage(keepDraft ? "Your draft is kept. Check it against the latest sheet, then save to replace it." : "The latest saved sheet is loaded.");
        setConflict(null); setLatest(null);
    };

    const availableQuick = QUICK_ADD.filter((name) => !sheet.draft.some((field) => field.name.trim().toLowerCase() === name.toLowerCase()));
    const editable = canEdit && !!productId && saving !== active;
    return (
        <div className="space-y-5">
            <section className="overflow-hidden rounded-3xl border border-[#eadbcf] bg-[#fffaf5] shadow-sm">
                <div className="flex flex-col gap-3 px-4 py-5 sm:px-7 sm:py-7 lg:flex-row lg:items-center lg:justify-between">
                    <div className="flex items-start gap-4">
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#f9e8d9] text-[#b84a1d]"><MeasurementIcon name="measurement" className="h-7 w-7" /></div>
                        <div><p className="text-[11px] font-bold uppercase tracking-[0.16em] text-[#a65732]">Made to fit</p><h2 className="mt-1 text-xl font-bold text-slate-900 sm:text-2xl">Measurement sheets</h2><p className="mt-1 max-w-2xl text-sm leading-6 text-slate-600">Keep a separate measurement sheet for each fit.</p></div>
                    </div>
                    <div className="hidden items-center gap-2 rounded-full border border-[#eadbcf] bg-white/80 px-4 py-2 text-xs font-medium text-slate-600 lg:flex"><span className="h-2 w-2 rounded-full bg-[#b66c3d]" /> Product templates</div>
                </div>
                <div className="grid grid-cols-2 gap-2 border-t border-[#f0e4da] p-3 sm:gap-3 sm:p-5" aria-label="Choose measurement sheet">
                    {(["men", "ladies"] as const).map((profile) => {
                        const selected = active === profile;
                        const item = sheets[profile];
                        return <button key={profile} type="button" aria-pressed={selected} onClick={() => { setActive(profile); setMessage(null); }} className={`group flex min-h-[90px] flex-col items-start gap-2 rounded-2xl border p-3 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 focus-visible:ring-offset-2 sm:flex-row sm:items-center sm:gap-4 sm:p-4 ${selected ? "border-[#c85a2c] bg-white shadow-sm" : "border-[#eee3da] bg-white/60 hover:border-[#d9b9a6] hover:bg-white"}`}>
                            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl sm:h-11 sm:w-11 ${selected ? "bg-[#fbe9dc] text-[#b34418]" : "bg-[#f6f1ed] text-[#805f4f]"}`}><MeasurementIcon name={profile === "men" ? "chest" : "bodice"} className="h-6 w-6" /></span>
                            <span className="min-w-0 flex-1"><span className="block text-base font-semibold text-slate-900">{LABEL[profile]}</span><span className="mt-1 block text-xs text-slate-600">{item.saved === null ? "Suggested sheet · not saved" : `${item.saved.length} saved measurement${item.saved.length === 1 ? "" : "s"}`}</span></span>
                            {item.saved !== null && dirty(profile) && <span className="text-xs font-medium text-[#a35023]">Edited</span>}
                            <span className={`hidden h-4 w-4 rounded-full border-2 sm:block ${selected ? "border-[#bb4d20] bg-[#bb4d20] shadow-[inset_0_0_0_3px_white]" : "border-slate-300"}`} aria-hidden="true" />
                        </button>;
                    })}
                </div>
            </section>

            {!productId && <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">Save the product first, then set up each measurement sheet.</div>}
            {productId && !sheet.version && <div role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">Measurement sheets are not available yet. Reload the product to try again; no sheet has been changed.</div>}
            <section className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 px-5 py-5 sm:px-7">
                    <div><p className="text-[11px] font-bold uppercase tracking-[0.14em] text-[#a65732]">{LABEL[active]} sheet</p><h3 className="mt-1 text-lg font-semibold text-slate-900">Measurements to collect</h3><p className="mt-1 text-sm text-slate-600">Choose the fields and mark the ones your team must complete.</p></div>
                    <div className="flex flex-wrap items-center gap-3"><span className="rounded-full bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-600">{sheet.draft.length} fields · {sheet.draft.filter((f) => f.required).length} required</span><button type="button" onClick={save} disabled={!editable || !!saving || !sheet.version || !dirty(active)} className="rounded-xl bg-[#d94e1f] px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#b93d16] focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-45">{saving === active ? "Saving…" : `Save ${LABEL[active]} sheet`}</button></div>
                </div>
                <div className="px-5 pt-4 sm:px-7">
                    <p className="text-xs leading-5 text-slate-600">{sheet.saved === null ? "This is a suggested starting sheet. It will not be used until you save it." : dirty(active) ? "You have unsaved changes on this sheet." : "Saved. Changes to the other sheet will not affect this one."}</p>
                    {legacyFields.length > 0 && sheet.saved === null && <button type="button" disabled={!editable} onClick={() => { if (same(sheet.draft, defaults(active)) || window.confirm("Replace the unsaved fields on this sheet with the existing shared fields?")) setDraft(active, () => clone(legacyFields)); }} className="mt-2 text-sm font-semibold text-[#b9431b] underline underline-offset-4 disabled:opacity-50">Start from the existing shared fields instead</button>}
                    {message && <p role="status" className={`mt-3 rounded-xl px-3 py-2 text-sm ${conflict ? "bg-amber-50 text-amber-900" : "bg-slate-50 text-slate-700"}`}>{message}</p>}
                    {conflict && conflict === active && <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950"><p>Another person saved this sheet after you opened it. Your draft has not been overwritten.</p><button type="button" onClick={reviewLatest} disabled={loadingLatest} className="mt-2 font-semibold underline underline-offset-4">{loadingLatest ? "Loading…" : "Review latest saved sheet"}</button>{latest?.profile === active && <div className="mt-3"><p className="font-semibold">Latest saved fields</p><p className="mt-1 break-words">{latest.fields === null ? "No sheet saved yet." : latest.fields.length ? latest.fields.map((f) => f.name).join(", ") : "Empty sheet"}</p><div className="mt-3 flex flex-wrap gap-3"><button type="button" onClick={() => applyLatest(false)} className="rounded-lg border border-amber-400 bg-white px-3 py-2 font-semibold">Replace my draft with latest</button><button type="button" onClick={() => applyLatest(true)} className="rounded-lg border border-amber-400 bg-white px-3 py-2 font-semibold">Keep my draft for review</button></div><p className="mt-2 text-xs">Keeping your draft allows you to save it over the latest sheet after review.</p></div>}</div>}
                </div>
                <div className="grid grid-cols-1 gap-3 p-5 sm:p-7 xl:grid-cols-2">
                    {sheet.draft.map((field, i) => <div key={`${active}-${i}`} className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-[#fcfbfa] p-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#f8eae0] text-[#b84a1d]"><MeasurementIcon name={field.name} className="h-6 w-6" /></span>
                        <div className="min-w-[130px] flex-1"><label htmlFor={`${active}-name-${i}`} className="sr-only">Measurement name</label><input id={`${active}-name-${i}`} value={field.name} maxLength={100} disabled={!editable} onChange={(event) => update(i, { name: event.target.value })} className="block w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-100 disabled:opacity-60" placeholder="Measurement name" /></div>
                        <div className="w-24"><label htmlFor={`${active}-unit-${i}`} className="sr-only">Unit for {field.name || "measurement"}</label><input id={`${active}-unit-${i}`} value={field.unit ?? ""} maxLength={30} disabled={!editable} onChange={(event) => update(i, { unit: event.target.value })} className="block w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-100 disabled:opacity-60" placeholder="Unit" /></div>
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700"><input type="checkbox" checked={field.required} disabled={!editable} onChange={(event) => update(i, { required: event.target.checked })} className="h-4 w-4 accent-[#c94a1e]" /> Required</label>
                        <button type="button" disabled={!editable} onClick={() => setDraft(active, (fields) => fields.filter((_, index) => index !== i))} aria-label={`Remove ${field.name || "measurement"}`} className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-red-50 hover:text-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 disabled:opacity-40"><span aria-hidden="true" className="text-xl">×</span></button>
                    </div>)}
                    {sheet.draft.length === 0 && <div className="col-span-full rounded-2xl border border-dashed border-slate-300 px-5 py-8 text-center text-sm text-slate-600">No measurements on this sheet. Add one below, or save an empty sheet if none are needed.</div>}
                </div>
                <div className="border-t border-slate-100 bg-[#fcfaf8] px-5 py-5 sm:px-7"><p className="text-sm font-semibold text-slate-900">Add a measurement</p><p className="mt-1 text-xs text-slate-600">Choose a common field or add your own.</p><div className="mt-3 flex flex-wrap gap-2">{availableQuick.map((name) => <button key={name} type="button" disabled={!editable} onClick={() => add(name)} className="rounded-full border border-[#ead9cb] bg-white px-3 py-1.5 text-xs font-medium text-[#91451f] hover:border-[#c9754b] focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-600 disabled:opacity-40">+ {name}</button>)}</div><div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_120px_auto_auto] sm:items-end"><div><label htmlFor="custom-measurement-name" className="text-xs font-medium text-slate-600">Custom name</label><input id="custom-measurement-name" value={custom.name} maxLength={100} disabled={!editable} onChange={(e) => updateCustom({ name: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(custom.name, custom.unit, custom.required); } }} placeholder="e.g. Ankle width" className="mt-1 block w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" /></div><div><label htmlFor="custom-measurement-unit" className="text-xs font-medium text-slate-600">Unit</label><input id="custom-measurement-unit" value={custom.unit} maxLength={30} disabled={!editable} onChange={(e) => updateCustom({ unit: e.target.value })} className="mt-1 block w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" /></div><label className="flex items-center gap-2 pb-2 text-sm text-slate-700"><input type="checkbox" checked={custom.required} disabled={!editable} onChange={(e) => updateCustom({ required: e.target.checked })} className="h-4 w-4 accent-[#c94a1e]" /> Required</label><button type="button" disabled={!editable || !custom.name.trim()} onClick={() => add(custom.name, custom.unit, custom.required)} className="rounded-lg border border-[#d8b49e] bg-white px-4 py-2 text-sm font-semibold text-[#a6441c] hover:bg-orange-50 disabled:opacity-40">Add field</button></div></div>
            </section>
            <section className="rounded-3xl border border-slate-200 bg-white p-5 sm:p-7"><div className="flex items-center gap-3"><span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#f8eae0] text-[#b84a1d]"><MeasurementIcon name="measurement" className="h-6 w-6" /></span><div><h3 className="text-base font-semibold text-slate-900">Sales preview</h3><p className="text-xs text-slate-600">A preview of the fields on this sheet.</p></div></div><div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">{sheet.draft.map((field, i) => <div key={i}><span className="block text-xs font-medium text-slate-600">{field.name || "Unnamed measurement"}{field.unit ? ` (${field.unit})` : ""}{field.required && <span className="ml-1 text-red-700">*</span>}</span><div className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-500">Enter value…</div></div>)}</div></section>
        </div>
    );
}
