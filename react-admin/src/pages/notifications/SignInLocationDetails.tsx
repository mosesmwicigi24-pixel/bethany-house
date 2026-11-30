import { useEffect, useState } from "react";
import { get, sessionBound } from "@/api/client";
import { Modal } from "@/components/ui/Modal";
import { useAuthStore } from "@/store/auth.store";

type LocationDetails = {
    event_id: string;
    account_name: string;
    account_email: string | null;
    device: string;
    status: "pending" | "granted" | "denied" | "unavailable" | "expired";
    latitude: number | null;
    longitude: number | null;
    accuracy_m: number | null;
    captured_at: string | null;
    expires_at: string | null;
};

/** The server checks super-admin access before returning sensitive coordinates. */
export function SignInLocationDetails({ eventId, onClose }: { eventId: string; onClose: () => void }) {
    const user = useAuthStore((s) => s.user);
    const token = useAuthStore((s) => s.token);
    const userId = user?.id;
    const [revision, setRevision] = useState(0);
    const [result, setResult] = useState<{ eventId: string; token: string; roles: string; revision: number; data?: LocationDetails; error?: boolean } | null>(null);
    const roles = (user?.roles ?? []).map((role) => role.name).sort().join("|");
    useEffect(() => {
        if (!token || !userId) return;
        let active = true;
        void get<{ data: LocationDetails }>(`/v1/admin/security/sign-in-locations/${encodeURIComponent(eventId)}`, sessionBound(token))
            .then((response) => { if (active) setResult({ eventId, token, roles, revision, data: response.data }); })
            .catch(() => { if (active) setResult({ eventId, token, roles, revision, error: true }); });
        return () => { active = false; };
    }, [eventId, token, userId, roles, revision]);
    // Coordinates never enter the shared query cache and are not rendered for
    // a different session, role set, event, or a failed/reloading request.
    const current = !!user && !!token && result?.eventId === eventId && result.token === token && result.roles === roles && result.revision === revision;
    const item = current && !result?.error ? result?.data : undefined;
    const validCoordinates = item?.status === "granted" && typeof item.latitude === "number" && Number.isFinite(item.latitude)
        && typeof item.longitude === "number" && Number.isFinite(item.longitude);
    const mapUrl = validCoordinates
        ? `https://www.openstreetmap.org/?mlat=${encodeURIComponent(item.latitude!)}&mlon=${encodeURIComponent(item.longitude!)}#map=14/${encodeURIComponent(item.latitude!)}/${encodeURIComponent(item.longitude!)}`
        : null;

    return <Modal open onClose={onClose} title="Sign-in location" size="sm">
        <div className="space-y-3 text-sm text-surface-600">
            {!current && <p>Loading location…</p>}
            {current && result?.error && <p role="alert">This location is unavailable or you do not have access to it.</p>}
            {item && <div><p className="text-xs text-surface-500">Account (current details)</p><p className="font-semibold text-surface-900">{item.account_name}</p><p>{item.account_email}</p><p>{item.device}</p></div>}
            {item && !validCoordinates && <p>{item.status === "pending" ? "The device has not shared a location yet." : item.status === "denied" ? "The device did not grant location permission." : "Location is unavailable or has expired."}</p>}
            {validCoordinates && <>
                <p>This location was reported by the signing-in device and may be approximate.</p>
                <p className="font-medium tabular-nums text-surface-900">{item.latitude!.toFixed(5)}, {item.longitude!.toFixed(5)}</p>
                {item.accuracy_m !== null && <p>Reported accuracy: approximately {Math.ceil(item.accuracy_m).toLocaleString()} metres.</p>}
                {item.captured_at && <p>Reported {new Date(item.captured_at).toLocaleString("en-KE")}.</p>}
                {mapUrl && <p><a href={mapUrl} target="_blank" rel="noopener noreferrer" className="text-brand-600 underline">Open in OpenStreetMap</a><span className="block text-xs text-surface-500">Opening the map shares these coordinates with OpenStreetMap.</span></p>}
            </>}
            <div className="flex justify-end gap-2">
                <button type="button" className="btn-ghost btn-sm" onClick={() => setRevision((value) => value + 1)} disabled={!current}>Refresh</button>
                <button type="button" className="btn-primary btn-sm" onClick={onClose}>Close</button>
            </div>
        </div>
    </Modal>;
}
