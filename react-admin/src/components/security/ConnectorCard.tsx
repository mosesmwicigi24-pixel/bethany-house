import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { profileApi, type ConnectorState } from "@/api/profile";
import { useToastStore } from "@/store/toast.store";
import { Spinner } from "@/components/ui/Spinner";
import type { ApiError } from "@/types";

/**
 * Profile → Claude connector (owner, 2026-12-07): lets the owner's Claude read
 * the Hub's reports. Read-only; customer phone numbers and emails are never
 * sent. The token is shown once, here, and works at the connector's address
 * only. Making one asks for a fresh confirmation first (the server's step-up,
 * handled by the client). Shown to the owner alone; the server refuses anyone
 * else.
 */
export function ConnectorCard() {
    const qc = useQueryClient();
    const toast = useToastStore();
    const [token, setToken] = useState<string | null>(null);
    const [confirmOff, setConfirmOff] = useState(false);

    const { data, isLoading } = useQuery({ queryKey: ["profile-connector"], queryFn: () => profileApi.connector() });
    const state: ConnectorState | undefined = data?.data;

    const create = useMutation({
        mutationFn: () => profileApi.createConnector(),
        onSuccess: (res) => {
            setToken(res.token);
            qc.setQueryData(["profile-connector"], { data: res.data });
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    const remove = useMutation({
        mutationFn: () => profileApi.removeConnector(),
        onSuccess: (res) => {
            setToken(null);
            setConfirmOff(false);
            toast.success(res.message);
            qc.setQueryData(["profile-connector"], { data: res.data });
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    const copy = (text: string, what: string) => {
        navigator.clipboard?.writeText(text).then(
            () => toast.success(`${what} copied`),
            () => toast.error("Could not copy. Select the text and copy it by hand."),
        );
    };

    const day = (iso: string | null) =>
        iso ? new Date(iso).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" }) : null;

    return (
        <div className="card">
            <div className="card-header flex items-center justify-between gap-3">
                <h3 className="font-semibold text-sm text-surface-900">Claude connector — reports</h3>
                {state && !token && (
                    <button className="btn-primary btn-sm" onClick={() => create.mutate()} disabled={create.isPending}>
                        {create.isPending && <Spinner size="xs" className="border-white/30 border-t-white" />}
                        {state.active ? "Make a new token" : "Set up"}
                    </button>
                )}
            </div>
            <div className="card-body space-y-3">
                <p className="text-xs text-surface-500">
                    Lets your Claude read the Hub&apos;s reports, as you see them. It can read only: it cannot change, create or
                    send anything. Customer phone numbers and emails are never sent. What Claude reads leaves the Hub and
                    becomes part of your Claude conversation.
                </p>

                {isLoading && <Spinner size="sm" />}

                {state && !token && (
                    <p className="text-xs text-surface-700">
                        {state.active
                            ? <>On since {day(state.created_at)}. {state.last_used_at ? `Last used ${day(state.last_used_at)}.` : "Not used yet."} Works until {day(state.expires_at)}.</>
                            : "Off. Claude cannot read the Hub."}
                    </p>
                )}

                {token && state && (
                    <div className="space-y-3 p-3 rounded-xl border border-line bg-surface-50">
                        <p className="text-xs font-semibold text-warning-dark">Copy the token now. It is not shown again.</p>
                        <ol className="text-xs text-surface-700 space-y-2 list-decimal pl-4">
                            <li>In Claude, open Settings, then Connectors, then &quot;Add custom connector&quot;.</li>
                            <li>
                                Name it &quot;Bethany House Hub&quot; and paste this address:
                                <CopyRow value={state.url} label="Address" onCopy={copy} />
                            </li>
                            <li>
                                Under &quot;Request headers&quot;, add a header named <span className="font-mono">Authorization</span> with this value:
                                <CopyRow value={`Bearer ${token}`} label="Header value" onCopy={copy} />
                            </li>
                            <li>Save, then start a new Claude conversation and ask for a report.</li>
                        </ol>
                        <button className="btn-secondary btn-sm" onClick={() => setToken(null)}>I have copied it</button>
                    </div>
                )}

                {state?.active && !token && (
                    confirmOff ? (
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs text-surface-700">Switch the connector off? Claude will stop reading the Hub at once.</span>
                            <button className="btn-secondary btn-sm" onClick={() => setConfirmOff(false)} disabled={remove.isPending}>Keep it on</button>
                            <button className="btn-danger btn-sm" onClick={() => remove.mutate()} disabled={remove.isPending}>Switch off</button>
                        </div>
                    ) : (
                        <button className="text-xs text-danger hover:underline" onClick={() => setConfirmOff(true)}>Switch the connector off</button>
                    )
                )}
            </div>
        </div>
    );
}

function CopyRow({ value, label, onCopy }: { value: string; label: string; onCopy: (text: string, what: string) => void }) {
    return (
        <span className="mt-1 flex items-center gap-2">
            <code className="flex-1 min-w-0 break-all rounded-lg bg-white border border-line px-2 py-1.5 text-2xs text-surface-800">{value}</code>
            <button type="button" className="btn-secondary btn-sm shrink-0" onClick={() => onCopy(value, label)}>Copy</button>
        </span>
    );
}
