import { useEffect, useState } from "react";
import { useAuthStore } from "@/store/auth.store";
import { useToastStore } from "@/store/toast.store";
import { profileApi } from "@/api/profile";
import type { ApiError } from "@/types";
import { Modal } from "@/components/ui/Modal";
import { PinLockOverlay } from "./PinLockOverlay";
import { StepUpDialog } from "./StepUpDialog";
import { TerminalPinForm } from "./TerminalPinForm";
import { waitForInitialSignInLocationPermission } from "@/lib/signInLocationPermission";

/**
 * Console-wide sign-in safety (Phase 4C): the PIN lock, the step-up dialog,
 * and — for someone whose session PIN-locks but who has no PIN yet — a prompt
 * to set one (without it the idle limit signs them out instead).
 */
export function SecurityPrompts() {
    const user = useAuthStore((s) => s.user);
    const locationEventId = useAuthStore((s) => s.locationEventId);
    const [dismissed, setDismissed] = useState(false);
    const needsPin = !!user && user.session_policy?.on_idle === "pin_lock" && user.terminal_pin_set === false;
    const pinPromptOpen = needsPin && !dismissed;

    return (
        <>
            <PinLockOverlay />
            <StepUpDialog />
            <Modal open={needsPin && !dismissed} onClose={() => setDismissed(true)} title="Set your terminal PIN" size="sm">
                <div className="space-y-3 text-sm">
                    <p className="text-surface-600">
                        After {user?.session_policy?.idle_minutes ?? 5} minutes without use the till locks. With a PIN you unlock it in a
                        second and your sale stays open; without one you have to sign in again with your password.
                    </p>
                    <TerminalPinForm onSaved={() => setDismissed(true)} />
                </div>
            </Modal>
            {/* One prompt at a time: the device name waits for the PIN prompt. */}
            {user && locationEventId && <SignInLocationCapture eventId={locationEventId} />}
            {!pinPromptOpen && (user?.current_device?.association_status === "pending"
                ? <AssociateThisDevice key={`${user.id}:${user.current_device.id}`} />
                : (!user?.current_device?.association_status || user.current_device.association_status === "legacy") && <NameThisDevice key={`${user?.id}:${user?.current_device?.id}`} />)}
        </>
    );
}

const NOT_NOW_KEY = "bh_device_name_not_now";

// Prevent duplicate capture requests when React mounts effects twice.
const activeLocationEvents = new Set<string>();

/** Login explains the purpose; the browser controls location permission. */
function SignInLocationCapture({ eventId }: { eventId: string }) {
    const clearLocationEvent = useAuthStore((s) => s.clearLocationEvent);
    useEffect(() => {
        if (activeLocationEvents.has(eventId)) return;
        activeLocationEvents.add(eventId);
        const initial = useAuthStore.getState();
        const token = initial.token;
        const userId = initial.user?.id;
        const isCurrent = () => !!token && useAuthStore.getState().token === token && useAuthStore.getState().user?.id === userId;
        const send = async (location: Parameters<typeof profileApi.submitSignInLocation>[1]) => {
            try { if (token && isCurrent()) await profileApi.submitSignInLocation(eventId, location, token); }
            catch { /* A location outage never blocks sign-in; the event expires as unavailable. */ }
            finally { activeLocationEvents.delete(eventId); clearLocationEvent(eventId); }
        };
        const capture = () => {
            if (!isCurrent()) { activeLocationEvents.delete(eventId); return; }
            try {
                navigator.geolocation.getCurrentPosition(
                    (position) => void send({ status: "granted", latitude: position.coords.latitude, longitude: position.coords.longitude,
                        accuracy_m: position.coords.accuracy, captured_at: new Date(position.timestamp).toISOString() }),
                    (error) => void send({ status: error.code === 1 ? "denied" : "unavailable" }),
                    { enableHighAccuracy: false, timeout: 10000, maximumAge: 0 },
                );
            } catch { void send({ status: "unavailable" }); }
        };
        const checkPermission = async () => {
            await waitForInitialSignInLocationPermission();
            if (!isCurrent()) { activeLocationEvents.delete(eventId); return; }
            if (!navigator.geolocation) return send({ status: "unavailable" });
            let state: PermissionState | undefined;
            try { state = (await navigator.permissions?.query({ name: "geolocation" }))?.state; }
            catch { /* An unsupported permission query must not be treated as granted. */ }
            if (!isCurrent()) { activeLocationEvents.delete(eventId); return; }
            if (state === "granted") return capture();
            return send({ status: state === "denied" ? "denied" : "unavailable" });
        };
        void checkPermission();
    }, [eventId, clearLocationEvent]);
    return null;
}

/** Association is per account. It identifies a browser installation, not hardware. */
function AssociateThisDevice() {
    const user = useAuthStore((s) => s.user);
    const setUser = useAuthStore((s) => s.setUser);
    const toast = useToastStore();
    const [name, setName] = useState("");
    const [saving, setSaving] = useState(false);
    const [later, setLater] = useState(false);
    const device = user?.current_device;

    if (!user || !device || device.association_status !== "pending" || later) return null;
    const suggestion = `${user.first_name}'s ${device.kind_label}`;

    const decide = async (decision: "accept" | "decline") => {
        const chosen = (name.trim() || suggestion).slice(0, 60);
        const token = useAuthStore.getState().token;
        const isCurrent = () => useAuthStore.getState().token === token && useAuthStore.getState().user?.id === user.id;
        if (!token || !isCurrent()) return;
        setSaving(true);
        try {
            const res = await profileApi.associateDevice(device.id, decision, decision === "accept" ? chosen : undefined, token);
            if (isCurrent()) {
                setUser({ ...useAuthStore.getState().user!, current_device: res.device });
                toast.success(decision === "accept" ? "This browser is associated with your account." : "This browser was not associated with your account.");
            }
        } catch (err) {
            if (isCurrent()) toast.error((err as ApiError).message ?? "Could not save your device choice. Please try again.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal open onClose={() => { if (!saving) setLater(true); }} title="Associate this device?" size="sm">
            <div className="space-y-3 text-sm">
                <p className="text-surface-600">You signed in using <strong>{device.facts}</strong>. Would you like to associate this browser with your account?</p>
                <label className="block font-medium text-surface-700" htmlFor="association-device-name">Device name</label>
                <input id="association-device-name" autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !saving && (name.trim().length === 0 || name.trim().length >= 2)) void decide("accept"); }}
                    className="input w-full" placeholder={suggestion} />
                <p className="text-2xs text-surface-500">The name is for your account. Clearing browser data or using another browser can make this device appear new. This does not change your sign-in security.</p>
                <div className="space-y-2">
                    <button type="button" onClick={() => void decide("accept")} disabled={saving || (name.trim().length > 0 && name.trim().length < 2)} className="btn-primary btn-sm w-full">Associate device</button>
                    <div className="flex justify-center gap-2">
                        <button type="button" onClick={() => setLater(true)} disabled={saving} className="btn-ghost btn-sm">Not now</button>
                        <button type="button" onClick={() => void decide("decline")} disabled={saving} className="btn-ghost btn-sm">Don’t associate</button>
                    </div>
                </div>
            </div>
        </Modal>
    );
}

/**
 * Named sign-in devices: after a sign-in on a device with no name, ask for
 * one ("Moses' MacBook", "Till 1 — Nairobi shop"), so sign-in alerts and
 * device lists say whose machine it is. "Not now" asks again next session.
 */
function NameThisDevice() {
    const user = useAuthStore((s) => s.user);
    const setUser = useAuthStore((s) => s.setUser);
    const toast = useToastStore();
    const device = user?.current_device ?? null;
    const [notNow, setNotNow] = useState(() => {
        try { return sessionStorage.getItem(NOT_NOW_KEY) === String(device?.id ?? ""); } catch { return false; }
    });
    const [name, setName] = useState("");
    const [saving, setSaving] = useState(false);

    if (!user || !device || !device.needs_name || notNow) return null;
    const suggestion = `${user.first_name}'s ${device.kind_label}`;

    const skip = () => {
        try { sessionStorage.setItem(NOT_NOW_KEY, String(device.id)); } catch { /* storage blocked: asks again on reload */ }
        setNotNow(true);
    };
    const save = async () => {
        const chosen = (name.trim() || suggestion).slice(0, 60);
        const token = useAuthStore.getState().token;
        const isCurrent = () => useAuthStore.getState().token === token && useAuthStore.getState().user?.id === user.id;
        if (!token || !isCurrent()) return;
        setSaving(true);
        try {
            const res = await profileApi.renameDevice(device.id, chosen, token);
            if (isCurrent()) {
                setUser({ ...useAuthStore.getState().user!, current_device: res.device });
                toast.success(`This device is now “${chosen}”.`);
            }
        } catch (err) {
            if (isCurrent()) toast.error((err as ApiError).message ?? "Could not name this device.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal open onClose={skip} title="Name this device" size="sm">
            <div className="space-y-3 text-sm">
                <p className="text-surface-600">
                    This is a <strong>{device.facts}</strong> we haven’t got a name for. Give it one so sign-in alerts and your
                    device list say whose machine it is — for example your own laptop, or a shop till.
                </p>
                <input
                    autoFocus
                    value={name}
                    maxLength={60}
                    onChange={(e) => setName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
                    className="input w-full"
                    placeholder={suggestion}
                />
                <p className="text-2xs text-surface-400">A website can’t read a device’s own name, so it’s kept here. You can change it later under Profile → Sessions.</p>
                <div className="flex justify-end gap-2">
                    <button onClick={skip} className="btn-ghost btn-sm">Not now</button>
                    <button onClick={() => void save()} disabled={saving || (name.trim().length > 0 && name.trim().length < 2)} className="btn-primary btn-sm">
                        {name.trim() ? "Save" : `Save as “${suggestion}”`}
                    </button>
                </div>
            </div>
        </Modal>
    );
}
