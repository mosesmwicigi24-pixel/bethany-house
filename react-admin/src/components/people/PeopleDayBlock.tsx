import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import { timeClockApi } from "@/api/attendance";
import { peopleC1Api } from "@/api/people-c1";
import { usePermissions } from "@/hooks/usePermissions";
import { TeamNow } from "@/pages/people/OverviewPage";

function PeopleIcon({ kind }: { kind: "day" | "team" | "requests" }) {
    return (
        <span aria-hidden="true" className={clsx(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl",
            kind === "day" ? "bg-orange-50 text-orange-700" :
                kind === "team" ? "bg-blue-50 text-blue-700" : "bg-amber-50 text-amber-700",
        )}>
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                {kind === "day" && <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>}
                {kind === "team" && <><circle cx="9" cy="8" r="3" /><path d="M3.5 19v-1a5.5 5.5 0 0 1 11 0v1M16 5.5a3 3 0 0 1 0 5.8M17 13a5 5 0 0 1 3.5 4.8V19" /></>}
                {kind === "requests" && <><rect x="5" y="4.5" width="14" height="16" rx="2" /><path d="M9 4.5h6M9 12l2 2 4-4" /></>}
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
    const { data: status } = useQuery({ queryKey: ["time-clock-status"], queryFn: () => timeClockApi.status(), refetchInterval: 60_000 });
    const { data: o } = useQuery({ queryKey: ["people-overview"], queryFn: () => peopleC1Api.overview(), enabled: teamView, refetchInterval: 60_000 });
    const active = status?.active_entry ?? null;
    const t = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    return (
        <div className={clsx("grid gap-4", teamView ? "grid-cols-1 lg:grid-cols-3" : "grid-cols-1")}>
            <div className="card h-full overflow-hidden">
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
            {teamView && o && (
                <>
                    <div className="card h-full overflow-hidden">
                        <div className="flex items-center gap-3 px-5 pt-5"><PeopleIcon kind="team" /><h3 className="min-w-0 flex-1 font-semibold text-sm text-surface-900">Your team now</h3><Link to="/people/overview" className="text-xs font-medium text-brand-600 hover:underline">Overview</Link></div>
                        <div className="max-h-56 overflow-y-auto px-5 pb-5 pt-4"><TeamNow o={o} compact /></div>
                    </div>
                    <div className="card h-full overflow-hidden">
                        <div className="flex items-center gap-3 px-5 pt-5"><PeopleIcon kind="requests" /><h3 className="min-w-0 flex-1 font-semibold text-sm text-surface-900">Needs you</h3><Link to="/people/requests" className="text-xs font-medium text-brand-600 hover:underline">{o.requests.count ? `All ${o.requests.count}` : "Requests"}</Link></div>
                        <div className="px-5 pb-5 pt-4">
                            {o.requests.items.length === 0 ? <p className="text-sm text-surface-500">Nothing waiting on you.</p> : (
                                <ul className="space-y-1.5">{o.requests.items.slice(0, 5).map(it => <li key={`${it.kind}-${it.id}`} className="text-sm truncate"><Link to={it.href} className="hover:underline">{it.person} · {it.summary}</Link></li>)}</ul>
                            )}
                            {o.period && <p className="mt-2 text-2xs text-surface-400">Pay period ends {o.period.ends_on} · {o.period.approved}/{o.period.people} timesheets approved</p>}
                        </div>
                    </div>
                </>
            )}
        </div>
    );
}
