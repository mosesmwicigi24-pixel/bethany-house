import type { ReactNode } from "react";

/** Visual cues for dashboard metrics. Labels alongside these icons carry the meaning. */
export type MetricIconName =
    | "cash" | "sales" | "collected" | "order" | "cart-wait" | "in-progress"
    | "customer" | "box" | "low-stock" | "shipment" | "payment" | "purchase-order";

export function MetricIcon({ name }: { name: MetricIconName }) {
    let graphic: ReactNode;
    switch (name) {
        case "cash":
            // Banknotes and a coin: physical cash in the till.
            graphic = <><rect x="2" y="5" width="18" height="11" rx="2"/><path d="M5 8h1m10 5h1M6 19h8"/><circle cx="11" cy="10.5" r="2.5"/><circle cx="19" cy="18" r="3.5"/><path d="M19 16.5v3m-.8-1.5h1.6"/></>;
            break;
        case "sales":
            // A receipt with an upward trend: orders sold, not cash collected.
            graphic = <><path d="M5 3h12l2 2v16l-2-1-2 1-2-1-2 1-2-1-2 1-2-1V3Z"/><path d="M8 8h7M8 11h3M8 16l2.5-2.5 2.2 1.8 3.3-3.3M14.5 12H16v1.5"/></>;
            break;
        case "collected":
            // A coin entering a receiving hand: money received across methods.
            graphic = <><circle cx="16" cy="6.5" r="3.5"/><path d="M16 5v3m-.8-1.5h1.6M2.5 16h3l3-2h4.8a1.7 1.7 0 0 1 0 3H10"/><path d="M2.5 20h4l2 1h5l6.7-3.4a1.4 1.4 0 0 0-1.3-2.5L15 17"/></>;
            break;
        case "order":
            graphic = <><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3.5h6v3H9zM8 10h8M8 13h8M8 16h5"/></>;
            break;
        case "cart-wait":
            graphic = <><path d="M2 4h2l2.2 10.5h10.5l1.2-5.5M6.2 14.5l-1 2h11"/><circle cx="8" cy="19.5" r="1.4"/><circle cx="16" cy="19.5" r="1.4"/><circle cx="18.5" cy="5.5" r="3.5"/><path d="M18.5 3.8v2l1.2.8"/></>;
            break;
        case "in-progress":
            graphic = <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2M5 4l-2 2m16-2 2 2"/></>;
            break;
        case "customer":
            graphic = <><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20v-1.5a6.5 6.5 0 0 1 13 0V20M16 5.5a3.5 3.5 0 0 1 0 6.8M17 14a5 5 0 0 1 4.5 5v1"/></>;
            break;
        case "box":
            graphic = <><path d="m12 2.5 8.5 4.6v9.8L12 21.5l-8.5-4.6V7.1L12 2.5Z"/><path d="M3.5 7.1 12 12l8.5-4.9M12 12v9.5M8 4.7l8.5 4.8"/></>;
            break;
        case "low-stock":
            graphic = <><path d="m10 3 7 3.8v7.1L10 18l-7-4.1V6.8L10 3Z"/><path d="M3 6.8 10 11l7-4.2M10 11v7"/><circle cx="18" cy="17" r="4"/><path d="M18 15v2.5m0 1.5h.01"/></>;
            break;
        case "shipment":
            graphic = <><path d="M2 5h12v11H2zM14 9h4l4 4v3h-8V9Z"/><circle cx="6.5" cy="18" r="2"/><circle cx="18" cy="18" r="2"/><path d="M14 12h6"/></>;
            break;
        case "payment":
            graphic = <><rect x="2" y="5" width="18" height="11" rx="2"/><circle cx="10.5" cy="10.5" r="2.5"/><path d="M5 8h1m10 5h1"/><circle cx="18" cy="18" r="4"/><path d="m16.2 18 1.2 1.2 2.5-2.5"/></>;
            break;
        case "purchase-order":
            graphic = <><rect x="4" y="4" width="16" height="18" rx="2"/><path d="M9 3h6v3H9zM8 10h8M8 13h8M8 16h4"/><path d="m14 18 1.5 1.5 3-3"/></>;
            break;
    }
    return <svg aria-hidden="true" className="h-5 w-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">{graphic}</svg>;
}
