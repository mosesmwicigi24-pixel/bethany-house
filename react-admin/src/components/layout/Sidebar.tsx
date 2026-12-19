import { useState, useEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { clsx } from "clsx";
import { useQuery } from "@tanstack/react-query";
import { get } from "@/api/client";
import { useAuthStore } from "@/store/auth.store";
import { usePermissions } from "@/hooks/usePermissions";
import type { NavGroup } from "@/types";
import { gateAllows } from "@/lib/navGate";
import { AvatarImage } from "@/components/ui/AvatarImage";

// ─── Role name formatter ───────────────────────────────────────────────────────
function formatRoleName(raw: string): string {
    if (!raw) return raw;
    // Convert snake_case / slug to Title Case words
    return raw
        .replace(/_/g, " ")
        .replace(/-/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase());
}

// PermissionGate is used by pages; Sidebar uses can() inline for nav filtering

// ─── Navigation definition ────────────────────────────────────────────────────
export const NAV: NavGroup[] = [
    // ── Workspace ────────────────────────────────────────────────────────────
    // Personal / at-a-glance items. Dashboard is the true "overview"; Approvals
    // sits here because it spans procurement AND payment workflows and needs
    // visibility for all roles that action it daily.
    {
        label: "Workspace",
        items: [
            {
                label: "Dashboard",
                href: "/dashboard",
                icon: "dashboard",
                permission: "dashboard.view",
            },
            {
                label: "Approvals",
                href: "/approvals",
                icon: "approvals",
                // Phase 3B: one queue for everyone who signs a band (procurement,
                // stock, expenses, finance, payment void/move, payment proofs)
                // and "My submissions" for everyone who raises something that
                // needs approval. Same list as the App.tsx route guard and the
                // command palette. The server decides what each person can sign.
                anyOfPermissions: ["procurement.approve", "inventory.approve", "expenses.approve", "approvals.finance_sign", "payments.void", "payments.reassign", "payments.approve_international", "payments.request_void", "payments.request_reassign", "procurement.create", "inventory.adjust", "inventory.transfer", "expenses.create", "products.edit", "products.edit_cost", "orders.set_deposit", "settings.financial_propose", "settings.pricing_rate_propose"],
            },
            {
                label: "Notifications",
                href: "/notifications",
                icon: "notifications",
                permission: "notifications.view",
            },
            {
                label: "Messages",
                href: "/comms",
                icon: "messages",
                // Deliberately ungated: /admin/channels checks no permission
                // (every staff account messages; threads are as private as
                // their record). A slug here would be one the API never checks.
            },
        ],
    },

    // ── My Workday (People C1; renamed from "Me", owner 2026-11-14) ───────────
    // Every staff member's own things. All ungated: each API is the person's
    // own record (time clock, roster, leave, timesheet, payslips, advances).
    {
        label: "My Workday",
        items: [
            { label: "Today", href: "/me", icon: "clock" },
            { label: "Updates", href: "/updates", icon: "notifications" },
            { label: "Checklists", href: "/forms", icon: "approvals" },
            { label: "Handbook", href: "/handbook", icon: "people" },
            { label: "Training", href: "/courses", icon: "approvals" },
            { label: "To sign", href: "/me/sign", icon: "people" },
            { label: "To-dos", href: "/todos", icon: "approvals" },
            { label: "Colleagues", href: "/colleagues", icon: "people" },
            { label: "Clock in", href: "/me/clock", icon: "clock" },
            { label: "My shifts", href: "/me/shifts", icon: "calendar" },
            { label: "My leave", href: "/me/leave", icon: "calendar" },
            { label: "My hours", href: "/me/timesheet", icon: "clock" },
            { label: "My payslips", href: "/me/payslips", icon: "expenses" },
            { label: "My advances", href: "/me/advances", icon: "imprest" },
        ],
    },

    // ── People (People C1) ────────────────────────────────────────────────────
    // The manager's, HR's and finance's screens, out of Setup. Permissions as
    // before: attendance.view_team reads the team, hr.view the files,
    // payroll.view the pay; each page hides its buttons without the write key.
    {
        label: "People",
        items: [
            { label: "Overview", href: "/people/overview", icon: "dashboard", permission: "attendance.view_team" },
            { label: "Requests", href: "/people/requests", icon: "approvals", permission: "attendance.view_team" },
            { label: "Attendance", href: "/settings/attendance", icon: "attendance", permission: "attendance.view_team" },
            { label: "Checklists", href: "/people/forms", icon: "approvals", permission: "forms.manage" },
            { label: "Roster", href: "/roster", icon: "calendar", permission: "attendance.view_team" },
            { label: "Timesheets", href: "/timesheets", icon: "clock", anyOfPermissions: ["attendance.view_team", "timesheets.lock"] },
            { label: "Leave", href: "/leave", icon: "calendar", permission: "attendance.view_team" },
            { label: "Employee files", href: "/people", icon: "people", permission: "hr.view" },
            { label: "Payroll", href: "/payroll", icon: "expenses", permission: "payroll.view" },
        ],
    },

    // ── Catalog ───────────────────────────────────────────────────────────────
    {
        label: "Catalog",
        items: [
            {
                label: "Products",
                href: "/catalogue/products",
                icon: "products",
                permission: "products.view",
            },
            {
                label: "Product clips",
                href: "/catalogue/products/clips",
                icon: "products",
                permission: "products.edit_any",
            },
            {
                label: "Categories",
                href: "/catalogue/categories",
                icon: "categories",
                permission: "products.view",
            },
        ],
    },

    // ── Sales ─────────────────────────────────────────────────────────────────
    {
        label: "Sales",
        items: [
            {
                label: "POS",
                href: "/pos",
                icon: "pos",
                permission: "pos.access",
            },
            {
                label: "Search all sales",
                href: "/sales/search",
                icon: "sales-search",
                anyOfPermissions: ["orders.view", "quotations.view"],
            },
            {
                label: "Till Sales",
                href: "/sales/pos-orders",
                icon: "orders",
                permission: "orders.view",
            },
            {
                label: "Web Orders",
                href: "/sales/online-orders",
                icon: "orders",
                permission: "orders.view",
            },
            {
                label: "Chat Orders",
                href: "/sales/whatsapp-orders",
                icon: "orders",
                permission: "orders.view",
            },
            {
                label: "Quoted Sales",
                href: "/sales/quoted-orders",
                icon: "orders",
                permission: "orders.view",
            },
            {
                label: "Pending Queue",
                href: "/sales/pending-queue",
                icon: "orders",
                permission: "orders.view",
            },
            {
                label: "Quotations",
                href: "/sales/quotations",
                icon: "orders",
                permission: "quotations.view",
            },
            {
                label: "Invoices",
                href: "/sales/invoices",
                icon: "orders",
                permission: "orders.view",
            },
            {
                label: "Interest Carts",
                href: "/sales/interest-carts",
                icon: "orders",
                // Pipeline lookup for Neema's "cart BH-…" WhatsApp handoffs —
                // whoever answers the till answers the handoff.
                permission: "orders.view",
            },
            {
                label: "Shipments",
                href: "/sales/shipments",
                icon: "shipments",
                permission: "shipment.view",
            },
            {
                label: "Customers",
                href: "/sales/customers",
                icon: "customers",
                // customers.view — what the list API checks. The profile's
                // addresses, credit and spend stay behind customers.insights
                // on the API, so a clerk opening this sees no more than her
                // POS picker already returns; finance (customers.view since
                // Phase 2, no insights) needs the page to read accounts.
                permission: "customers.view",
            },
            {
                label: "Balances",
                href: "/pos/outstanding-balances",
                icon: "eod-reports",
                // Chasing what customers owe is a manager's job, not a
                // cashier's.
                permission: "receivables.view",
            },
            {
                label: "Tills",
                href: "/pos/tills",
                icon: "eod-reports",
                // Count, verify, reconcile, correct (Phase 4B). Same gate as
                // the API's tills group; each step inside has its own key.
                anyOfPermissions: ["pos.access", "pos.tills_view_all", "pos.reconcile", "pos.till_correction"],
            },
            {
                label: "EoD Reports",
                href: "/pos/eod-reports",
                icon: "eod-reports",
                // Its own key since Phase 1C — was settings.view, which tied
                // reviewing takings to reading Setup. Finance holds it too.
                permission: "pos.eod_review",
            },
            {
                label: "EoD Settings",
                href: "/pos/eod-settings",
                icon: "eod-settings",
                // The settings API sits inside the till group (pos.access)
                // and saving is settings.edit.
                allOfPermissions: ["pos.access", "settings.edit"],
            },
        ],
    },

    // ── Production ────────────────────────────────────────────────────────────
    // Ordered to mirror the production workflow:
    //   Bill of Materials → Orders → WIP → QC → My Tasks
    // Auto-Assignees and Production Stages are configuration items and have
    // been moved to Setup where they belong.
    {
        label: "Production",
        items: [
            {
                label: "My Tasks",
                href: "/production/my-tasks",
                icon: "tasks",
                permission: "production.worker",
            },
            {
                label: "Production Orders",
                href: "/production/orders",
                icon: "production",
                permission: "production.view",
            },
            {
                label: "Work In Progress",
                href: "/production/wip",
                icon: "wip",
                permission: "production.view",
            },
            {
                label: "Quality Control",
                href: "/production/qc",
                icon: "qc",
                // QC is a separate responsibility: tailors complete work and
                // SUBMIT it; only people who hold a QC permission review it.
                // A plain tailor never sees this item.
                anyOfPermissions: ["production.submit_qc", "production.approve_qc"],
            },
            {
                label: "Calendar",
                href: "/production/calendar",
                icon: "calendar",
                // /admin/production/schedule is production.view, which every
                // raise_order holder also has (PermissionDependencyService).
                permission: "production.view",
            },
            {
                label: "Bill of Materials",
                href: "/production/bom",
                icon: "bom",
                // BOMs carry material costs. raise_order used to sit here,
                // which handed the costing page to every till clerk.
                permission: "production.view_bom",
            },
        ],
    },

    // ── Inventory ─────────────────────────────────────────────────────────────
    {
        label: "Inventory",
        items: [
            {
                label: "Stock Levels",
                href: "/inventory/stock-levels",
                icon: "stock",
                permission: "inventory.view",
            },
            {
                label: "Product Serials",
                href: "/inventory/serials",
                icon: "stock",
                permission: "inventory.view",
            },
            {
                label: "Stock Adjustments",
                href: "/inventory/adjustments",
                icon: "adjustments",
                permission: "inventory.view",
            },
            {
                label: "Stock Transfers",
                href: "/inventory/transfers",
                icon: "transfers",
                permission: "inventory.view",
            },
            {
                label: "Raw Materials",
                href: "/inventory/materials",
                icon: "materials",
                permission: "inventory.view",
            },
            {
                label: "Low Stock Alerts",
                href: "/inventory/low-stock",
                icon: "alerts",
                permission: "inventory.view",
            },
        ],
    },

    // ── Procurement ───────────────────────────────────────────────────────────
    // Approvals removed from here - promoted to Workspace so finance staff
    // who only have payments.approve_international can find it.
    {
        label: "Procurement",
        items: [
            {
                label: "Purchase Orders",
                href: "/procurement/purchase-orders",
                icon: "purchase-orders",
                permission: "procurement.view",
            },
            {
                label: "Suppliers",
                href: "/procurement/suppliers",
                icon: "suppliers",
                permission: "procurement.view",
            },
            {
                label: "Goods Receipt",
                href: "/procurement/goods-receipt",
                icon: "grn",
                // The GRN list is procurement.view; receiving is checked on
                // the action, not the page.
                permission: "procurement.view",
            },
            {
                label: "Purchase Returns",
                href: "/procurement/returns",
                icon: "returns",
                permission: "procurement.view",
            },
        ],
    },

    // ── Expenses ──────────────────────────────────────────────────────────────
    // Renamed from "Finance" to match actual scope (expenses only).
    // "Categories & Budgets" is configuration and has been moved to Setup.
    {
        label: "Expenses",
        items: [
            {
                label: "Expenses",
                href: "/expenses",
                icon: "expenses",
                permission: "expenses.view",
            },
            {
                // The petty-cash float: balance, top-ups, cash counts.
                label: "Imprest",
                href: "/expenses/imprest",
                icon: "imprest",
                permission: "expenses.view",
            },
            {
                label: "Categories",
                href: "/expenses/settings",
                icon: "budget",
                permission: "expenses.budgets",
            },
            {
                label: "Analytics",
                href: "/expenses/analytics",
                icon: "reports",
                // /admin/expenses/summary is expenses.view. (Clerks no
                // longer hold expenses at all since Phase 2.)
                permission: "expenses.view",
            },
        ],
    },

    // ── Marketing ─────────────────────────────────────────────────────────────
    {
        label: "Marketing",
        items: [
            {
                label: "Seasons",
                href: "/marketing/seasons",
                icon: "calendar",
                                // Not products.view — reading the catalogue is not
                // running the marketing calendar.
                permission: "marketing.view",
            },
            {
                label: "Campaigns",
                href: "/marketing/campaigns",
                icon: "taxes",
                permission: "marketing.view",
            },
        ],
    },

    // ── Home Front Customization ────────────────────────────────────────────────
    {
        label: "Home Front Customization",
        items: [
            {
                label: "Home Page",
                href: "/home-front/home",
                icon: "dashboard",
                                // These edit the PUBLIC storefront. They were reachable
                // by anyone who could read the product catalogue.
                permission: "marketing.view",
            },
            {
                label: "Product Pages",
                href: "/home-front/products",
                icon: "products",
                permission: "marketing.view",
            },
        ],
    },

    // ── Insights ───────────────────────────────────────────────────────────────
    {
        label: "Insights",
        items: [
            {
                label: "Storefront Insights",
                href: "/insights",
                icon: "countries",
                // Visitors and buyers by country: the storefront's half of
                // Customers & Neema (was reports.view; Phase 3A).
                permission: "reports.customers",
            },
        ],
    },

    // ── Finance ───────────────────────────────────────────────────────────────
    // Both money views live together: the raw payment ledger and the analytical
    // Financial Report (P&L / expenses / tax / cash flow — was "Finance" under
    // Reports, which read as a confusing duplicate of this section).
    {
        label: "Finance",
        items: [
            {
                label: "Payment Transactions",
                href: "/finance/transactions",
                icon: "transactions",
                // NOT payments.view — every cashier holds that so they can
                // record a takings. The ledger has its own permission.
                permission: "payments.transactions",
            },
            // The Financial Report moved into Reports as "Finance & Cash"
            // (reports consolidation, 2026-10-01).
        ],
    },

    // ── Reports ───────────────────────────────────────────────────────────────
    // The consolidated Reports module (owner brief, 2026-10-01): a few deep
    // pages, each answering one management question, instead of many shallow
    // ones. Unconfirmed Orders is a tab of Sales & Orders; Neema, Channels and
    // Geography are tabs of Customers & Neema; the Intelligence group's Signals
    // is a Reports page. The Business Explorer and Data Quality join this list
    // when they are built — never as empty pages.
    {
        label: "Reports",
        items: [
            // One permission per page (Role Hardening Plan §6, Phase 3A) — the
            // same slug each page's API checks (report.page:<page>).
            { label: "Executive Overview",      href: "/reports",             icon: "reports",         permission: "reports.executive" },
            { label: "Sales & Orders",          href: "/reports/sales",       icon: "orders",          permission: "reports.sales" },
            { label: "Customers & Neema",       href: "/reports/customers",   icon: "customers",       permission: "reports.customers" },
            { label: "Finance & Cash",          href: "/reports/finance",     icon: "expenses",        permission: "reports.financial" },
            { label: "Production & Fulfilment", href: "/reports/production",  icon: "production",      permission: "reports.production" },
            { label: "Inventory",               href: "/reports/inventory",   icon: "stock",           permission: "reports.inventory" },
            { label: "Procurement & Suppliers", href: "/reports/procurement", icon: "purchase-orders", permission: "reports.procurement" },
            { label: "Staff, Outlets & Performance", href: "/reports/performance", icon: "outlets", permission: "reports.performance" },
            // Signals' feeds (/admin/intelligence/*) check reports.signals on
            // top of each card's module permission.
            { label: "Signals",                 href: "/reports/signals",     icon: "intelligence",    permission: "reports.signals" },
            { label: "Business Explorer",       href: "/reports/explorer",    icon: "layers",          permission: "reports.explorer" },
            { label: "Audit & Data Quality",    href: "/reports/data-quality", icon: "qc",             permission: "reports.data_quality" },
        ],
    },

    // ── Setup ─────────────────────────────────────────────────────────────────
    // Ordered broad-to-specific, with logical clusters:
    //   Identity → Locations → Access control →
    //   Localisation → Transactional config → Production config → Audit
    {
        label: "Setup",
        items: [
            // Identity
            {
                label: "Business",
                href: "/settings/business",
                icon: "business",
                permission: "settings.view",
            },
            // Locations
            {
                label: "Outlets",
                href: "/settings/outlets",
                icon: "outlets",
                // The page and its API are outlets.view (outlet managers hold
                // outlets.view/edit). settings.view here hid it from them once
                // they left Setup, while the route itself still let them in.
                permission: "outlets.view",
            },
            {
                label: "Attendance rules",
                href: "/settings/attendance-rules",
                icon: "attendance",
                // Read with attendance.view_team; saving needs settings.edit (People C1).
                permission: "attendance.view_team",
            },
            {
                label: "Automations",
                href: "/settings/automations",
                icon: "notifications",
                // Read with attendance.view_team; saving needs settings.edit (People C2).
                permission: "attendance.view_team",
            },
            {
                label: "Holidays",
                href: "/settings/holidays",
                icon: "calendar",
                // Ungated like Messages: /holidays is read by every staff
                // member; the page hides its buttons without hr.edit.
            },
            // Access control (grouped together)
            {
                label: "Roles",
                href: "/settings/roles",
                icon: "roles",
                permission: "roles.view",
            },
            {
                label: "Users",
                href: "/settings/users",
                icon: "users",
                permission: "users.view",
            },
            // Localisation cluster
            // Countries, Languages and Shipping are technical reference data:
            // the platform head edits them with setup.technical; settings.view
            // still reads them (Phase 2).
            {
                label: "Countries",
                href: "/settings/countries",
                icon: "countries",
                anyOfPermissions: ["settings.view", "setup.technical"],
            },
            {
                label: "Currencies",
                href: "/settings/currencies",
                icon: "currencies",
                // Phase 3C: finance and admin read it to propose rate changes.
                anyOfPermissions: ["settings.view", "settings.financial_propose", "settings.pricing_rate_propose"],
            },
            {
                label: "Languages",
                href: "/settings/languages",
                icon: "languages",
                anyOfPermissions: ["settings.view", "setup.technical"],
            },
            // Transactional config cluster
            {
                label: "Tax Rates",
                href: "/settings/taxes",
                icon: "taxes",
                // Phase 3C: finance reads it to propose rate changes.
                anyOfPermissions: ["settings.view", "settings.financial_propose"],
            },
            {
                label: "Discount limits",
                href: "/settings/discount-limits",
                icon: "discount",
                // The API is the super_admin's by role (owner.only).
                superAdminOnly: true,
            },
            {
                label: "Payment Methods",
                href: "/settings/payment-methods",
                icon: "payments-setup",
                // Phase 3C: finance reads it to propose settlement changes.
                anyOfPermissions: ["settings.view", "settings.financial_propose"],
            },
            {
                label: "Shipping",
                href: "/settings/shipping",
                icon: "shipping",
                anyOfPermissions: ["settings.view", "setup.technical"],
            },
            // Production configuration (moved from Production group)
            {
                label: "Production Stages",
                href: "/settings/production/stages",
                icon: "layers",
                permission: "production.configure_auto_assignees",
            },
            {
                label: "Auto-Assignees",
                href: "/settings/production/auto-assignees",
                icon: "auto-assign",
                permission: "production.configure_auto_assignees",
            },
            // Expense configuration (moved from Expenses group)
            // {
            //     label: "Expense Categories",
            //     href: "/expenses/settings",
            //     icon: "budget",
            //     permission: "expenses.budgets",
            // },
            // Audit (always last)
            {
                label: "Activity Logs",
                href: "/settings/activity-logs",
                icon: "activity-logs",
                // The audit trail is the owner's: the API is role:super_admin.
                superAdminOnly: true,
            },
            {
                label: "Recycle Bin",
                href: "/settings/trash",
                icon: "trash",
                permission: "settings.manage",
            },
            {
                label: "Database Management",
                href: "/settings/database",
                icon: "database",
                // The API is role:super_admin (and settings.manage_database).
                superAdminOnly: true,
            },
        ],
    },
];

/**
 * Which menu item a path belongs to: an exact match, or the MOST SPECIFIC
 * prefix. A plain prefix test lit "Executive Overview" (/reports) on every
 * report page (/reports/sales…) beside the page's own entry — two items
 * highlighted at once (reports consolidation, 2026-10-01).
 */
const ALL_HREFS = NAV.flatMap((g) => g.items.map((i) => i.href));
function isActiveHref(pathname: string, href: string): boolean {
    if (pathname === href) return true;
    if (!pathname.startsWith(href + "/")) return false;
    return !ALL_HREFS.some((h) => h !== href && h.length > href.length
        && (pathname === h || pathname.startsWith(h + "/")));
}

// ─── Icon map ─────────────────────────────────────────────────────────────────
const Icon = ({ name }: { name: string }) => {
    const paths: Record<string, React.ReactNode> = {
        business: (
            <>
                <path d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
            </>
        ),
        countries: (
            <>
                <circle cx="12" cy="12" r="10" />
                <path d="M12 2a14.5 14.5 0 000 20M12 2a14.5 14.5 0 010 20M2 12h20M4.5 7h15M4.5 17h15" />
            </>
        ),
        currencies: (
            <>
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v8M9.5 10.5h4a1.5 1.5 0 010 3h-3a1.5 1.5 0 000 3h4" />
            </>
        ),
        languages: (
            <>
                <path d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129" />
            </>
        ),
        taxes: (
            <>
                <path d="M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2zM10 8.5a.5.5 0 11-1 0 .5.5 0 011 0zm5 5a.5.5 0 11-1 0 .5.5 0 011 0z" />
            </>
        ),
        discount: (
            <>
                <path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z" />
                <line x1="7" y1="7" x2="7.01" y2="7" />
            </>
        ),
        "payments-setup": (
            <>
                <rect x="1" y="4" width="22" height="16" rx="2" />
                <line x1="1" y1="10" x2="23" y2="10" />
            </>
        ),
        dashboard: (
            <>
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <rect x="14" y="14" width="7" height="7" rx="1" />
            </>
        ),
        pos: (
            <>
                <path d="M3 5a2 2 0 012-2h14a2 2 0 012 2v4H3V5z" />
                <path d="M3 9h18v10a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                <path d="M8 14h8" />
            </>
        ),
        "eod-reports": (
            <>
                <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2" />
                <rect x="9" y="3" width="6" height="4" rx="1" />
                <path d="M9 12h6M9 16h4" />
                <circle cx="16.5" cy="16.5" r="3" />
                <path d="M16.5 15v1.5l1 1" />
            </>
        ),
        "eod-settings": (
            <>
                <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                <circle cx="12" cy="12" r="3" />
            </>
        ),
        "sales-search": (
            <>
                <circle cx="10.5" cy="10.5" r="6.5" />
                <path d="m16 16 4 4" />
            </>
        ),
        orders: (
            <>
                <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2" />
                <rect x="9" y="3" width="6" height="4" rx="1" />
                <path d="M9 12h6M9 16h4" />
            </>
        ),
        shipments: (
            <>
                <path d="M5 17H3a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v9a2 2 0 01-2 2h-2" />
                <circle cx="9" cy="20" r="2" /><circle cx="16" cy="20" r="2" />
                <path d="M14 3v5h5" />
            </>
        ),
        customers: (
            <>
                <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" />
            </>
        ),
        "purchase-orders": (
            <>
                <path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4z" />
                <line x1="3" y1="6" x2="21" y2="6" />
                <path d="M16 10a4 4 0 01-8 0" />
            </>
        ),
        suppliers: (
            <>
                <path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                <polyline points="9 22 9 12 15 12 15 22" />
            </>
        ),
        grn: (
            <>
                <path d="M5 12l5 5L20 7" />
            </>
        ),
        returns: (
            <>
                <path d="M3 10h10a8 8 0 018 8v2M3 10l6 6M3 10l6-6" />
            </>
        ),
        production: (
            <>
                <path d="M12 2L2 7l10 5 10-5-10-5z" />
                <path d="M2 17l10 5 10-5M2 12l10 5 10-5" />
            </>
        ),
        wip: (
            <>
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
            </>
        ),
        bom: (
            <>
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="8" y1="13" x2="16" y2="13" />
                <line x1="8" y1="17" x2="16" y2="17" />
            </>
        ),
        qc: (
            <>
                <path d="M22 11.08V12a10 10 0 11-5.93-9.14" />
                <polyline points="22 4 12 14.01 9 11.01" />
            </>
        ),
        stock: (
            <>
                <path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z" />
            </>
        ),
        adjustments: (
            <>
                <path d="M12 4v16m-4-4l4 4 4-4M4 8h16" />
            </>
        ),
        transfers: (
            <>
                <path d="M5 12h14M12 5l7 7-7 7" />
            </>
        ),
        materials: (
            <>
                <path d="M12 2a10 10 0 100 20A10 10 0 0012 2z" />
                <path d="M12 8v8M8 12h8" />
            </>
        ),
        alerts: (
            <>
                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
            </>
        ),
        products: (
            <>
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <path d="M8 21h8M12 17v4" />
            </>
        ),
        categories: (
            <>
                <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
            </>
        ),
        users: (
            <>
                <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" />
            </>
        ),
        roles: (
            <>
                <rect x="3" y="11" width="18" height="11" rx="2" />
                <path d="M7 11V7a5 5 0 0110 0v4" />
            </>
        ),
        outlets: (
            <>
                <path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
            </>
        ),
        shipping: (
            <>
                <path d="M8.25 18.75a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 01-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124a17.902 17.902 0 00-3.213-9.193 2.056 2.056 0 00-1.58-.86H14.25M16.5 18.75h-2.25m0-11.177v-.958c0-.568-.422-1.048-.987-1.106a48.554 48.554 0 00-10.026 0 1.106 1.106 0 00-.987 1.106v7.635m12-6.677v6.677m0 4.5v-4.5m0 0h-12" />
            </>
        ),
        logs: (
            <>
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                <line x1="8" y1="10" x2="16" y2="10" />
                <line x1="8" y1="14" x2="16" y2="14" />
                <line x1="8" y1="18" x2="12" y2="18" />
            </>
        ),
        // Phase 4 - tailor task workspace
        tasks: (
            <>
                <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2" />
                <rect x="9" y="3" width="6" height="4" rx="1" />
                <path d="M9 12l2 2 4-4" />
            </>
        ),
        // Phase 6 - notifications bell
        notifications: (
            <>
                <path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 01-3.46 0" />
            </>
        ),
        messages: (
            <>
                <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
            </>
        ),
        clock: (
            <>
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
            </>
        ),
        people: (
            <>
                <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" />
            </>
        ),
        // Approvals - checkmark shield
        approvals: (
            <>
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <path d="M9 12l2 2 4-4" />
            </>
        ),
        // Activity logs - clock with list lines
        "activity-logs": (
            <>
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
            </>
        ),
        // Attendance - clock face (time clock)
        attendance: (
            <>
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
            </>
        ),
        // Auto-assign - person with plus badge
        "auto-assign": (
            <>
                <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <line x1="19" y1="8" x2="19" y2="14" />
                <line x1="16" y1="11" x2="22" y2="11" />
            </>
        ),
        // Expenses - receipt with currency symbol
        expenses: (
            <>
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="9" y1="13" x2="15" y2="13" />
                <line x1="9" y1="17" x2="13" y2="17" />
                <path d="M11 10.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3z" />
            </>
        ),
        // Reports - bar chart with trend line
        reports: (
            <>
                <line x1="18" y1="20" x2="18" y2="10" />
                <line x1="12" y1="20" x2="12" y2="4" />
                <line x1="6" y1="20" x2="6" y2="14" />
                <path d="M2 20h20" />
            </>
        ),
        // Calendar - production calendar view
        calendar: (
            <>
                <rect x="3" y="4" width="18" height="18" rx="2" />
                <line x1="16" y1="2" x2="16" y2="6" />
                <line x1="8" y1="2" x2="8" y2="6" />
                <line x1="3" y1="10" x2="21" y2="10" />
                <rect x="7" y="14" width="3" height="3" rx="0.5" />
            </>
        ),
        // Layers - production stages
        layers: (
            <>
                <polygon points="12 2 2 7 12 12 22 7 12 2" />
                <polyline points="2 17 12 22 22 17" />
                <polyline points="2 12 12 17 22 12" />
            </>
        ),
        // Imprest - cash box with a coin slot
        imprest: (
            <>
                <rect x="3" y="8" width="18" height="12" rx="2" />
                <path d="M7 8V6a2 2 0 012-2h6a2 2 0 012 2v2" />
                <line x1="10" y1="12" x2="14" y2="12" />
                <circle cx="12" cy="16" r="1.5" />
            </>
        ),
        // Budget - calendar with coin
        budget: (
            <>
                <rect x="3" y="4" width="18" height="18" rx="2" />
                <line x1="16" y1="2" x2="16" y2="6" />
                <line x1="8" y1="2" x2="8" y2="6" />
                <line x1="3" y1="10" x2="21" y2="10" />
                <circle cx="12" cy="15" r="2" />
            </>
        ),
        // Transactions — two-way arrows (up/down)
        transactions: (
            <>
                <path d="M7 16V4m0 0L3 8m4-4l4 4" />
                <path d="M17 8v12m0 0l4-4m-4 4l-4-4" />
            </>
        ),
        // Intelligence - sparkle / lightbulb
        intelligence: (
            <>
                <path d="M9 18h6" />
                <path d="M10 22h4" />
                <path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0018 8 6 6 0 006 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 018.91 14" />
            </>
        ),
        // Database Management - stacked cylinder (DB) icon
        database: (
            <>
                <path d="M20 7c0 1.657-3.582 3-8 3S4 8.657 4 7m16 0c0-1.657-3.582-3-8-3S4 5.343 4 7m16 0v10c0 1.657-3.582 3-8 3s-8-1.343-8-3V7m16 5c0 1.657-3.582 3-8 3s-8-1.343-8-3" />
            </>
        ),
        // Trash / Recycle Bin
        trash: (
            <>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </>
        ),
    };

    return (
        <svg
            className="w-[18px] h-[18px] shrink-0"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {paths[name] ?? <circle cx="12" cy="12" r="10" />}
        </svg>
    );
};

// ─── User footer with dropdown ───────────────────────────────────────────────

function UserFooter({ collapsed }: { collapsed: boolean }) {
    const [open, setOpen] = useState(false);
    const [isLoggingOut, setIsLoggingOut] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    const navigate = useNavigate();
    const { user, logout } = useAuthStore();

    // Close on outside click
    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        };
        document.addEventListener("mousedown", handler);
        return () => document.removeEventListener("mousedown", handler);
    }, []);

    const handleLogout = async () => {
        setIsLoggingOut(true);
        try {
            await logout();
        } catch {
            // Swallow — clearAuth always runs inside logout()
        }
        navigate("/login");
    };

    if (!user) return null;

    const fullName = user.first_name || user.last_name
        ? `${user.first_name ?? ""} ${user.last_name ?? ""}`.trim()
        : (user.name ?? "");
    const initials = `${user.first_name?.[0] ?? ""}${user.last_name?.[0] ?? ""}`.toUpperCase() || fullName[0]?.toUpperCase() || "?";
    const roleName = formatRoleName(
        user.roles?.[0]?.display_name ?? user.roles?.[0]?.name ?? user.user_type ?? ""
    );

    if (collapsed) {
        return (
            <div className="px-2 py-3 border-t border-nav-border shrink-0 flex justify-center">
                <button
                    onClick={() => navigate("/settings/profile")}
                    title={fullName}
                    className="w-8 h-8 rounded-full bg-brand-500/20 flex items-center justify-center hover:bg-brand-500/30 transition-colors"
                >
                    <AvatarImage src={user.avatar_url} fallback={<span className="text-brand-300 text-xs font-semibold">{initials}</span>} />
                </button>
            </div>
        );
    }

    return (
        <div ref={ref} className="relative border-t border-nav-border shrink-0">
            {/* Dropdown menu - slides up above the footer */}
            {open && (
                <div className="absolute bottom-full left-2 right-2 mb-1 bg-nav-hover rounded-xl border border-nav-border shadow-xl overflow-hidden z-50">
                    <div className="px-4 py-3 border-b border-nav-border">
                        <p className="text-xs font-semibold text-white truncate">{fullName}</p>
                        <p className="text-2xs text-white/60 truncate mt-0.5">{user.email}</p>
                        {roleName && (
                            <span className="inline-block mt-1.5 px-2 py-0.5 rounded-full bg-brand-500/15 text-brand-400 text-2xs font-semibold">
                                {roleName}
                            </span>
                        )}
                    </div>
                    <ul className="py-1">
                        <li>
                            <button
                                onClick={() => { navigate("/settings/profile"); setOpen(false); }}
                                className="w-full flex items-center gap-3 px-4 py-2.5 text-xs text-white/80 hover:bg-nav-hover hover:text-white transition-colors"
                            >
                                <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
                                    <circle cx="12" cy="8" r="4" /><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7" />
                                </svg>
                                My Profile
                            </button>
                        </li>
                        <li className="border-t border-nav-border mt-1 pt-1">
                            <button
                                onClick={handleLogout}
                                disabled={isLoggingOut}
                                className="w-full flex items-center gap-3 px-4 py-2.5 text-xs text-danger hover:bg-danger/10 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                                {isLoggingOut ? (
                                    <div className="w-4 h-4 shrink-0 border-2 border-danger border-t-transparent rounded-full animate-spin" />
                                ) : (
                                    <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" />
                                    </svg>
                                )}
                                {isLoggingOut ? "Signing out…" : "Sign out"}
                            </button>
                        </li>
                    </ul>
                </div>
            )}

            {/* Footer trigger button */}
            <button
                onClick={() => setOpen((v) => !v)}
                className={clsx(
                    "w-full flex items-center gap-3 px-4 py-3 hover:bg-nav-hover transition-colors group",
                    open && "bg-nav-hover"
                )}
            >
                <div className="w-8 h-8 rounded-full bg-brand-500/20 flex items-center justify-center shrink-0 group-hover:bg-brand-500/30 transition-colors">
                    <AvatarImage src={user.avatar_url} fallback={<span className="text-brand-300 text-xs font-semibold">{initials}</span>} />
                </div>
                <div className="flex-1 min-w-0 text-left">
                    <p className="text-xs font-medium text-white truncate">{fullName}</p>
                    <p className="text-2xs text-white/60 truncate">{user.email}</p>
                    {roleName && (
                        <p className="text-2xs text-brand-400/80 truncate mt-0.5">{roleName}</p>
                    )}
                </div>
                <svg
                    className={clsx("w-3.5 h-3.5 text-white/60 shrink-0 transition-transform", open ? "rotate-180" : "")}
                    fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}
                >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
            </button>
        </div>
    );
}

// ─── Sidebar ─────────────────────────────────────────────────────────────────

interface SidebarProps {
    collapsed: boolean;
}

export function Sidebar({ collapsed }: SidebarProps) {
    const { can, isSuperAdmin } = usePermissions();
    const { user } = useAuthStore();
    const location = useLocation();

    // ── Live badge counts ─────────────────────────────────────────────────────
    const { data: notifCountData } = useQuery({
        queryKey: ["notif-count"],
        queryFn: () => get<{ count: number }>("/v1/admin/notifications/unread-count"),
        refetchInterval: 30_000,
        staleTime: 30_000,
    });
    const notifCount = notifCountData?.count ?? 0;

    const { data: channelsData } = useQuery({
        queryKey: ["channels"],
        queryFn: () => get<{ channels: { unread_count?: number }[] }>("/v1/admin/channels"),
        refetchInterval: 30_000,
        staleTime: 30_000,
    });
    const messagesCount = (channelsData?.channels ?? []).reduce(
        (sum, c) => sum + (c.unread_count ?? 0), 0
    );
    // People C1: what waits on this manager (leave, swaps, advances, timesheet fixes).
    const { data: requestsCountData } = useQuery({
        queryKey: ["people-requests-count"],
        queryFn: () => get<{ count: number }>("/v1/admin/people/requests/count"),
        enabled: can("attendance.view_team"),
        refetchInterval: 60_000,
        staleTime: 60_000,
    });
    const requestsCount = requestsCountData?.count ?? 0;

    // All groups collapsed by default; the active group auto-expands on mount
    const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
        // Production stays open: for a worker it IS the app, and hiding their
        // whole world behind a collapsed tray was a daily annoyance.
        Object.fromEntries(NAV.map((g) => [g.label, g.label === "Production"]))
    );

    useEffect(() => {
        const activeGroup = NAV.find((g) =>
            g.items.some((item) => isActiveHref(location.pathname, item.href))
        );
        if (activeGroup) {
            setExpandedGroups((prev) => ({ ...prev, [activeGroup.label]: true }));
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const toggleGroup = (label: string) =>
        setExpandedGroups((prev) => ({ ...prev, [label]: !prev[label] }));

    return (
        <aside
            className={clsx(
                "flex flex-col h-full bg-nav text-white transition-all duration-300 ease-spring",
                collapsed ? "w-16" : "w-64",
            )}
        >
            {/* Logo */}
            <div
                className={clsx(
                    "h-[60px] flex items-center border-b border-nav-border shrink-0 transition-all duration-300",
                    collapsed ? "px-4 justify-center" : "px-5",
                )}
            >
                {collapsed ? (
                    /* Collapsed: show favicon icon only */
                    <img
                        src={`${import.meta.env.BASE_URL}images/favicon-light.png`}
                        alt="Bethany House"
                        className="w-8 h-8 object-contain"
                    />
                ) : (
                    /* Expanded: show full logo */
                    <img
                        src={`${import.meta.env.BASE_URL}images/logo-light.png`}
                        alt="Bethany House"
                        className="h-8 w-auto object-contain"
                    />
                )}
            </div>

            {/* Nav */}
            <nav className="flex-1 overflow-y-auto py-3 no-scrollbar">
                {NAV.map((group) => {
                    // Filter items by permission — the same rule the route
                    // guards and the command palette apply (lib/navGate).
                    const visibleItems = group.items.filter((item) => gateAllows(item, { can, isSuperAdmin }));
                    if (!visibleItems.length) return null;

                    const isExpanded = expandedGroups[group.label];

                    return (
                        <div key={group.label} className="mb-1">
                            {/* Group label */}
                            {!collapsed && (
                                <button
                                    onClick={() => toggleGroup(group.label)}
                                    className="w-full flex items-center justify-between px-4 py-1.5 text-xs font-semibold tracking-widest uppercase text-white/55 hover:text-white transition-colors"
                                >
                                    {group.label}
                                    <svg
                                        className={clsx(
                                            "w-3 h-3 transition-transform",
                                            isExpanded ? "" : "-rotate-90",
                                        )}
                                        fill="none"
                                        viewBox="0 0 24 24"
                                        stroke="currentColor"
                                        strokeWidth={2.5}
                                    >
                                        <path
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                            d="M19 9l-7 7-7-7"
                                        />
                                    </svg>
                                </button>
                            )}

                            {/* Items */}
                            {(collapsed || isExpanded) && (
                                <ul className="mt-0.5">
                                    {visibleItems.map((item) => {
                                        const isActive = isActiveHref(location.pathname, item.href);

                                        return (
                                            <li key={item.href}>
                                                <Link
                                                    to={item.href}
                                                    title={
                                                        collapsed
                                                            ? item.label
                                                            : undefined
                                                    }
                                                    className={clsx(
                                                        "flex items-center gap-3 transition-colors duration-100 rounded-lg mx-2 my-0.5",
                                                        collapsed
                                                            ? "justify-center px-2 py-2.5"
                                                            : "px-3 py-2",
                                                        isActive
                                                            ? "bg-brand-500/20 text-brand-300"
                                                            : "text-white hover:bg-nav-hover hover:text-white",
                                                    )}
                                                >
                                                    <div className="relative shrink-0">
                                                        <Icon name={item.icon} />
                                                        {/* Collapsed-mode dot badge */}
                                                        {collapsed && (() => {
                                                            const liveCount =
                                                                item.icon === "notifications" ? notifCount :
                                                                item.icon === "messages" ? messagesCount : 0;
                                                            return liveCount > 0 ? (
                                                                <span className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-0.5 bg-danger text-white text-[9px] font-bold rounded-full flex items-center justify-center leading-none">
                                                                    {liveCount > 99 ? "99+" : liveCount}
                                                                </span>
                                                            ) : null;
                                                        })()}
                                                    </div>
                                                    {!collapsed && (
                                                        <span className="text-sm font-medium flex-1">
                                                            {item.label}
                                                        </span>
                                                    )}
                                                    {!collapsed && (() => {
                                                        const liveCount =
                                                            item.href === "/people/requests" ? requestsCount :
                                                            item.icon === "notifications" ? notifCount :
                                                            item.icon === "messages" ? messagesCount : 0;
                                                        const staticBadge = item.badge;
                                                        if (liveCount > 0) {
                                                            return (
                                                                <span className="ml-auto min-w-[20px] h-5 px-1.5 bg-danger text-white text-2xs font-bold rounded-full flex items-center justify-center leading-none">
                                                                    {liveCount > 99 ? "99+" : liveCount}
                                                                </span>
                                                            );
                                                        }
                                                        if (staticBadge) {
                                                            return (
                                                                <span className="ml-auto badge badge-warning text-2xs">
                                                                    {staticBadge}
                                                                </span>
                                                            );
                                                        }
                                                        return null;
                                                    })()}
                                                </Link>
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                        </div>
                    );
                })}
            </nav>

            {/* User footer */}
            <UserFooter collapsed={collapsed} />
        </aside>
    );
}
