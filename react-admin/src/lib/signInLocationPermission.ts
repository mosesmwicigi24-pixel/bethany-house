const REQUESTED_KEY = "bh_signin_location_permission_requested";
let pendingRequest: Promise<void> | null = null;

/** Called directly by the disclosed sign-in action, at most once per browser. */
export function requestInitialSignInLocationPermission(): void {
    if (typeof window === "undefined" || !navigator.geolocation || pendingRequest) return;
    try {
        if (localStorage.getItem(REQUESTED_KEY)) return;
        // Persist before asking so denial or dismissal never creates repeat prompts.
        localStorage.setItem(REQUESTED_KEY, "1");
    } catch { return; }
    pendingRequest = new Promise<void>((resolve) => {
        // Permission only: discard this pre-auth position. The authenticated
        // sign-in capture obtains a fresh reading and sends it to our server.
        const timeout = window.setTimeout(resolve, 12000);
        const finish = () => { window.clearTimeout(timeout); resolve(); };
        try {
            navigator.geolocation.getCurrentPosition(finish, finish,
                { enableHighAccuracy: false, timeout: 10000, maximumAge: 0 });
        } catch { finish(); }
    });
}

export function waitForInitialSignInLocationPermission(): Promise<void> {
    return pendingRequest ?? Promise.resolve();
}
