import { useQuery } from "@tanstack/react-query";
import { get } from "@/api/client";
import { Modal } from "@/components/ui/Modal";

type LocationDetails = {
    event_id: string;
    account_name: string;
    account_email: string;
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
    const location = useQuery({
        queryKey: ["sign-in-location", eventId],
        queryFn: () => get<{ data: LocationDetails }>(`/v1/admin/security/sign-in-locations/${encodeURIComponent(eventId)}`),
        retry: false,
        staleTime: 0,
    });
    const item = location.data?.data;
    const validCoordinates = item?.status === "granted" && typeof item.latitude === "number" && Number.isFinite(item.latitude)
        && typeof item.longitude === "number" && Number.isFinite(item.longitude);
    const mapUrl = validCoordinates
        ? `https://www.openstreetmap.org/?mlat=${encodeURIComponent(item.latitude!)}&mlon=${encodeURIComponent(item.longitude!)}#map=14/${encodeURIComponent(item.latitude!)}/${encodeURIComponent(item.longitude!)}`
        : null;

    return <Modal open onClose={onClose} title="Sign-in location" size="sm">
        <div className="space-y-3 text-sm text-surface-600">
            {location.isLoading && <p>Loading location…</p>}
            {location.isError && <p role="alert">This location is unavailable or you do not have access to it.</p>}
            {item && <div><p className="font-semibold text-surface-900">{item.account_name}</p><p>{item.account_email}</p><p>{item.device}</p></div>}
            {item && !validCoordinates && <p>{item.status === "pending" ? "The device has not shared a location yet." : item.status === "denied" ? "The device did not grant location permission." : "Location is unavailable or has expired."}</p>}
            {validCoordinates && <>
                <p>This location was reported by the signing-in device and may be approximate.</p>
                <p className="font-medium tabular-nums text-surface-900">{item.latitude!.toFixed(5)}, {item.longitude!.toFixed(5)}</p>
                {item.accuracy_m !== null && <p>Reported accuracy: approximately {Math.ceil(item.accuracy_m).toLocaleString()} metres.</p>}
                {item.captured_at && <p>Reported {new Date(item.captured_at).toLocaleString("en-KE")}.</p>}
                {mapUrl && <p><a href={mapUrl} target="_blank" rel="noopener noreferrer" className="text-brand-600 underline">Open in OpenStreetMap</a><span className="block text-xs text-surface-500">Opening the map shares these coordinates with OpenStreetMap.</span></p>}
            </>}
            <div className="flex justify-end gap-2">
                <button type="button" className="btn-ghost btn-sm" onClick={() => void location.refetch()} disabled={location.isFetching}>Refresh</button>
                <button type="button" className="btn-primary btn-sm" onClick={onClose}>Close</button>
            </div>
        </div>
    </Modal>;
}
