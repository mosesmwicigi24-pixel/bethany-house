import { Link } from "react-router-dom";
import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { timeClockApi } from "@/api/attendance";
import { peopleC1Api } from "@/api/people-c1";
import { usePermissions } from "@/hooks/usePermissions";
import { TeamNow } from "@/pages/people/OverviewPage";

function PeopleIcon({ kind }: { kind: "day" | "team" | "requests" }) {
    const id = useId();
    return (
        <span aria-hidden="true" className={clsx(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-white/80 to-transparent shadow-sm ring-1 ring-white/70",
            kind === "day" ? "bg-orange-50 text-orange-700" :
                kind === "team" ? "bg-amber-50 text-amber-800" : "bg-orange-50 text-orange-700",
        )}>
            <svg className="h-7 w-7" viewBox="0 0 32 32" fill="none" stroke="#754923" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
                <defs>
                    <linearGradient id={`${id}-person`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#ffe2a2"/><stop offset="1" stopColor="#b77731"/></linearGradient>
                    <linearGradient id={`${id}-light`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#fffdf2"/><stop offset="1" stopColor="#e4c69d"/></linearGradient>
                    <linearGradient id={`${id}-board`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#e7aa62"/><stop offset="1" stopColor="#a95a25"/></linearGradient>
                </defs>
                {kind === "day" && <><ellipse cx="15" cy="27" rx="12" ry="1.8" fill="#70451f" fillOpacity=".12" stroke="none"/><circle cx="12" cy="9" r="5" fill={`url(#${id}-person)`}/><path d="M4 24c0-5.5 3-8.5 8-8.5s8 3 8 8.5v1H4Z" fill={`url(#${id}-person)`}/><circle cx="23" cy="22" r="6.4" fill={`url(#${id}-light)`} strokeWidth="1.5"/><path d="M23 18.5v3.8l2.5 1.4" strokeWidth="1.5"/></>}
                {kind === "team" && <><ellipse cx="16" cy="27.5" rx="13" ry="1.8" fill="#70451f" fillOpacity=".12" stroke="none"/><circle cx="7" cy="10.5" r="3.7" fill={`url(#${id}-person)`}/><circle cx="25" cy="10.5" r="3.7" fill="#b5753c"/><path d="M2 23c0-4 1.7-6.5 5-6.5s5 2.5 5 6.5v2H2ZM20 23c0-4 1.7-6.5 5-6.5s5 2.5 5 6.5v2H20Z" fill={`url(#${id}-board)`}/><circle cx="16" cy="8" r="4.7" fill={`url(#${id}-person)`}/><path d="M9 25v-2c0-5.2 2.7-8 7-8s7 2.8 7 8v2Z" fill={`url(#${id}-light)`}/></>}
                {kind === "requests" && <><ellipse cx="16" cy="28" rx="11" ry="1.5" fill="#70451f" fillOpacity=".12" stroke="none"/><rect x="5" y="4.5" width="22" height="23" rx="2.5" fill={`url(#${id}-board)`}/><rect x="8" y="7.5" width="16" height="17" rx="1" fill={`url(#${id}-light)`}/><rect x="12" y="3" width="8" height="5" rx="1.4" fill="#edbf6f"/><path d="M11 12h9M11 16h5M11 20l2 2 6-6" strokeWidth="1.5"/></>}
            </svg>
        </span>
    );
}

/**
 * Home dashboard, People subtitles (C1): "Your day" for everyone, "Your team
 * now" and "Needs you" for a manager. Small, above the money cards.
 */
export function PeopleDayBlock() {
    const { can } = usePermissions();
    const teamView = can("attendance.view_team");
    const [activeTab, setActiveTab] = useState("day");
    const id = useId();
    const { data: status } = useQuery({ queryKey: ["time-clock-status"], queryFn: () => timeClockApi.status(), refetchInterval: 60_000 });
    const { data: o } = useQuery({ queryKey: ["people-overview"], queryFn: () => peopleC1Api.overview(), enabled: teamView, refetchInterval: 60_000 });
    const active = status?.active_entry ?? null;
    const t = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    const dayCard = (
            <div className="card h-full overflow-hidden border border-[#eadfd5] bg-[radial-gradient(ellipse_at_top_right,_#fdf0e2,_transparent_62%)] shadow-sm">
                <div className="flex items-center gap-3 px-5 pt-5">
                    <PeopleIcon kind="day" />
                    <h3 className="font-semibold text-sm text-surface-900">Your day</h3>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pb-5 pt-4 text-sm">
                    <Link to="/me/clock" className={clsx("rounded-xl px-3 py-2 font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600", active ? "bg-success-light text-success" : "bg-surface-100 text-surface-700")}>{active ? `Clocked in since ${t(active.clock_in_at)}` : "Not clocked in"}</Link>
                    <span className="text-surface-500">{status?.today_shift ? `Shift ${status.today_shift.starts_at}–${status.today_shift.ends_at}` : "No shift rostered today"}</span>
                    <Link to="/me" className="w-full pt-1 text-xs font-medium text-brand-600 hover:underline">Everything that is mine ›</Link>
                </div>
            </div>
    );
    const teamCard = teamView && o ? (
                    <div className="card h-full overflow-hidden border border-[#eadfd5] bg-[radial-gradient(ellipse_at_bottom_right,_#fbefe3,_transparent_62%)] shadow-sm">
                        <div className="flex items-center gap-3 px-5 pt-5"><PeopleIcon kind="team" /><h3 className="min-w-0 flex-1 font-semibold text-sm text-surface-900">Your team now</h3><Link to="/people/overview" className="text-xs font-medium text-brand-600 hover:underline">Overview</Link></div>
                        <div className="max-h-56 overflow-y-auto px-5 pb-5 pt-4"><TeamNow o={o} compact /></div>
                    </div>
    ) : null;
    const requestsCard = teamView && o ? (
                    <div className="card h-full overflow-hidden border border-[#eadfd5] bg-[radial-gradient(ellipse_at_bottom_right,_#fbefe3,_transparent_62%)] shadow-sm">
                        <div className="flex items-center gap-3 px-5 pt-5"><PeopleIcon kind="requests" /><h3 className="min-w-0 flex-1 font-semibold text-sm text-surface-900">Needs you</h3><Link to="/people/requests" className="text-xs font-medium text-brand-600 hover:underline">{o.requests.count ? `All ${o.requests.count}` : "Requests"}</Link></div>
                        <div className="px-5 pb-5 pt-4">
                            {o.requests.items.length === 0 ? <p className="text-sm text-surface-500">Nothing waiting on you.</p> : (
                                <ul className="space-y-1.5">{o.requests.items.slice(0, 5).map(it => <li key={`${it.kind}-${it.id}`} className="text-sm truncate"><Link to={it.href} className="hover:underline">{it.person} · {it.summary}</Link></li>)}</ul>
                            )}
                            {o.period && <p className="mt-2 text-2xs text-surface-400">Pay period ends {o.period.ends_on} · {o.period.approved}/{o.period.people} timesheets approved</p>}
                        </div>
                    </div>
    ) : null;
    const tabs = [
        { key: "day", label: "Your day", card: dayCard },
        ...(teamCard && requestsCard ? [
            { key: "team", label: "Your team", card: teamCard },
            { key: "requests", label: "Needs you", card: requestsCard },
        ] : []),
    ];
    const selectedIndex = Math.max(0, tabs.findIndex((tab) => tab.key === activeTab));
    return (
        <>
            <div className="space-y-2 lg:hidden">
                {tabs.length > 1 && <div role="tablist" aria-label="Your workday" className="flex gap-2 overflow-x-auto pb-1">
                    {tabs.map((tab, i) => <button key={tab.key} type="button" role="tab" id={`${id}-people-tab-${i}`} aria-controls={`${id}-people-panel-${i}`} aria-selected={i === selectedIndex} tabIndex={i === selectedIndex ? 0 : -1}
                        onClick={() => setActiveTab(tab.key)} onKeyDown={(event) => {
                            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                            event.preventDefault();
                            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (i + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                            setActiveTab(tabs[next].key);
                            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                        }}
                        className={clsx("flex min-w-[5.5rem] flex-1 flex-col items-center gap-1 rounded-xl border px-2 py-2 text-center text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600", i === selectedIndex ? "border-brand-300 bg-brand-50 text-brand-700" : "border-[#eadfd5] bg-white text-surface-700")}>
                        <PeopleIcon kind={tab.key === "day" ? "day" : tab.key === "team" ? "team" : "requests"} />
                        <span>{tab.label}{tab.key === "requests" && o?.requests.count ? ` · ${o.requests.count}` : ""}</span>
                    </button>)}
                </div>}
                {tabs.map((tab, i) => <div key={tab.key} id={`${id}-people-panel-${i}`} role={tabs.length > 1 ? "tabpanel" : undefined} aria-labelledby={tabs.length > 1 ? `${id}-people-tab-${i}` : undefined} hidden={i !== selectedIndex}>
                    {tab.card}
                </div>)}
            </div>
            <div className={clsx("hidden gap-4 lg:grid", teamView ? "lg:grid-cols-3" : "lg:grid-cols-1")}>
                {dayCard}{teamCard}{requestsCard}
            </div>
        </>
    );
}
