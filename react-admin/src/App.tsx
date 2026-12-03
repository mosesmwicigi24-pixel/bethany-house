import { useEffect } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";

import { AdminLayout } from "@/components/layout/AdminLayout";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { HomeRedirect } from "@/components/auth/HomeRedirect";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { ToastContainer } from "@/components/ui/Toast";
import { SecurityPrompts } from "@/components/security/SecurityPrompts";
import { useAuthStore } from "@/store/auth.store";

// Pages
import LoginPage from "@/pages/auth/LoginPage";
import DashboardPage from "@/pages/dashboard/DashboardPage";

// Lazy-loaded module pages
import { lazy, Suspense } from "react";
import { Spinner } from "@/components/ui/Spinner";

// ── Setup module ────────────────────────────────────────────────────────────
const BusinessSettingsPage = lazy(
    () => import("@/pages/setup/business/BusinessSettingsPage"),
);
const CountriesPage = lazy(
    () => import("@/pages/setup/countries/CountriesPage"),
);
const CurrenciesPage = lazy(
    () => import("@/pages/setup/currencies/CurrenciesPage"),
);
const LanguagesPage = lazy(
    () => import("@/pages/setup/languages/LanguagesPage"),
);
const TaxRatesPage = lazy(() => import("@/pages/setup/taxes/TaxRatesPage"));
const SeasonsPage = lazy(() => import("@/pages/marketing/seasons/SeasonsPage"));
const CampaignsPage = lazy(() => import("@/pages/marketing/campaigns/CampaignsPage"));
const HomeContentPage = lazy(() => import("@/pages/home-front/HomeContentPage"));
const ProductPagesPage = lazy(() => import("@/pages/home-front/ProductPagesPage"));
const InsightsPage = lazy(() => import("@/pages/insights/InsightsPage"));
const OutletsPage = lazy(() => import("@/pages/setup/outlets/OutletsPage"));
const AttendancePage = lazy(() => import("@/pages/setup/attendance/AttendancePage"));
const PaymentMethodsPage = lazy(
    () => import("@/pages/setup/payment-methods/PaymentMethodsPage"),
);
const RolesPage = lazy(() => import("@/pages/setup/roles/RolesPage"));
const UsersPage = lazy(() => import("@/pages/setup/users/UsersPage"));
const ActivityLogsPage = lazy(
    () => import("@/pages/setup/activity-logs/ActivityLogsPage"),
);
const MyDownloadsPage = lazy(() => import("@/pages/downloads/MyDownloadsPage"));
const DownloadApprovalsPage = lazy(() => import("@/pages/downloads/DownloadApprovalsPage"));
const TrashPage = lazy(
    () => import("@/pages/setup/trash/TrashPage"),
);
const ProfilePage = lazy(() => import("@/pages/profile/ProfilePage"));
const ShippingSettingsPage = lazy(
    () => import("@/pages/setup/shipping/ShippingSettingsPage"),
);
const DiscountLimitsPage = lazy(
    () => import("@/pages/setup/discount-limits/DiscountLimitsPage"),
);
const DatabaseManagementPage = lazy(
    () => import("@/pages/setup/database/DatabaseManagementPage"),
);

// ---- Catalogue Module ─────────────────────────────────────────
const CategoriesPage = lazy(
    () => import("@/pages/catalogue/categories/CategoriesPage"),
);
const ProductsPage = lazy(
    () => import("@/pages/catalogue/products/ProductsListPage"),
);
const ProductFormPage = lazy(
    () => import("@/pages/catalogue/products/ProductFormPage"),
);
const BulkClipsPage = lazy(
    () => import("@/pages/catalogue/products/BulkClipsPage"),
);

// --- Inventory -────────────────────────────────────────────────────────
const StockLevelsPage = lazy(() => import("@/pages/inventory/StockLevelsPage"));
const ProductSerialsPage = lazy(() => import("@/pages/inventory/ProductSerialsPage"));
const StockAdjustmentsPage = lazy(
    () => import("@/pages/inventory/StockAdjustmentsPage"),
);
const StockAdjustmentDetailPage = lazy(
    () => import("@/pages/inventory/StockAdjustmentDetailPage"),
);
const RawMaterialsPage = lazy(
    () => import("@/pages/inventory/RawMaterialsPage"),
);
const StockTransfersPage = lazy(
    () => import("@/pages/inventory/StockTransfersPage"),
);
const StockTransferDetailPage = lazy(
    () => import("@/pages/inventory/StockTransferDetailPage"),
);
const LowStockAlertsPage = lazy(
    () => import("@/pages/inventory/LowStockAlertsPage"),
);

// --- POS -────────────────────────────────────────────────────────
const PosPage = lazy(() => import("@/pages/pos/PosPage"));
const EodReportsPage = lazy(() => import("@/pages/pos/EodReportsPage"));
const TillsPage = lazy(() => import("@/pages/pos/TillsPage"));
const EodReportSettingsPage = lazy(() => import("@/pages/pos/EodReportSettingsPage"));
const OutstandingBalancesPage = lazy(() => import("@/pages/pos/OutstandingBalancesPage"));

const OrdersPage = lazy(() => import("@/pages/sales/orders/OrdersListPage"));
const SalesSearchPage = lazy(() => import("@/pages/sales/search/SalesSearchPage"));
const PendingQueuePage = lazy(() => import("@/pages/sales/orders/PendingQueuePage"));
const QuotationsPage = lazy(() => import("@/pages/sales/quotations/QuotationsPage"));
const InvoicesPage = lazy(() => import("@/pages/sales/invoices/InvoicesPage"));
const InterestCartsPage = lazy(() => import("@/pages/sales/interest/InterestCartsPage"));
const OrderDetailPage = lazy(
    () => import("@/pages/sales/orders/OrderDetailPage"),
);
const CustomersPage = lazy(
    () => import("@/pages/sales/customers/CustomersPage"),
);
const CustomerDetailPage = lazy(
    () => import("@/pages/sales/customers/CustomerDetailPage"),
);

// --- Procurement -────────────────────────────────────────────────────────
const SuppliersPage = lazy(() => import("@/pages/procurement/SuppliersPage"));
const PurchaseOrdersPage = lazy(
    () => import("@/pages/procurement/PurchaseOrdersPage"),
);
const PurchaseOrderDetailPage = lazy(
    () => import("@/pages/procurement/PurchaseOrderDetailPage"),
);
const GoodsReceiptPage = lazy(
    () => import("@/pages/procurement/GoodsReceiptPage"),
);
const GoodsReceiptDetailPage = lazy(
    () => import("@/pages/procurement/GoodsReceiptDetailPage"),
);
const PurchaseReturnsPage = lazy(
    () => import("@/pages/procurement/PurchaseReturnsPage"),
);
const PurchaseReturnDetailPage = lazy(
    () => import("@/pages/procurement/PurchaseReturnDetailPage"),
);

// --- Shipments -────────────────────────────────────────────────────────
const ShipmentsListPage = lazy(
    () => import("@/pages/sales/shipments/ShipmentsListPage"),
);
const ShipmentDetailPage = lazy(
    () => import("@/pages/sales/shipments/ShipmentDetailPage"),
);

const ApprovalsPage = lazy(() => import("@/pages/approvals/ApprovalsPage"));

//--Production -────────────────────────────────────────────────────────
const ProductionCalendarPage = lazy(() => import("@/pages/production/ProductionCalendarPage"));
const ProductionOrdersPage = lazy(() => import("@/pages/production/ProductionPage"));
const ProductionWIPPage     = lazy(() => import("@/pages/production/ProductionPage").then(m => ({ default: m.ProductionWIPPage })));
const ProductionBOMPage     = lazy(() => import("@/pages/production/ProductionPage").then(m => ({ default: m.ProductionBOMPage })));
const ProductionQCPage      = lazy(() => import("@/pages/production/ProductionPage").then(m => ({ default: m.ProductionQCPage })));
const ProductionOrderDetailPage = lazy(() => import("@/pages/production/ProductionOrderDetailPage"));
const TailorWorkspacePage = lazy(
    () => import("@/pages/production/TailorWorkspacePage"),
);
const TrackingPage = lazy(() => import("@/pages/tracking/TrackingPage"));
const PaymentLinkPage = lazy(() => import("@/pages/PaymentLinkPage"));
const OrderPage = lazy(() => import("@/pages/OrderPage"));
const HandoffPage = lazy(() => import("@/pages/HandoffPage"));
const PublicQuotationPage = lazy(() => import("@/pages/PublicQuotationPage"));
const NotificationsPage = lazy(
    () => import("@/pages/notifications/NotificationsPage"),
);
const CommsHub = lazy(() => import("@/pages/comms/CommsHub"));
const ClockPage = lazy(() => import("@/pages/me/ClockPage"));
const PeoplePage = lazy(() => import("@/pages/people/PeoplePage"));
const PersonPage = lazy(() => import("@/pages/people/PersonPage"));
const HolidaysPage = lazy(() => import("@/pages/setup/holidays/HolidaysPage"));
const RosterPage = lazy(() => import("@/pages/roster/RosterPage"));
const ShiftsPage = lazy(() => import("@/pages/me/ShiftsPage"));
const MyLeavePage = lazy(() => import("@/pages/me/LeavePage"));
const LeaveAdminPage = lazy(() => import("@/pages/leave/LeaveAdminPage"));
const MyTimesheetPage = lazy(() => import("@/pages/me/TimesheetPage"));
const TimesheetsPage = lazy(() => import("@/pages/timesheets/TimesheetsPage"));
const MyPayslipsPage = lazy(() => import("@/pages/me/PayslipsPage"));
const MyAdvancesPage = lazy(() => import("@/pages/me/AdvancesPage"));
const MePage = lazy(() => import("@/pages/me/MePage"));
const PeopleOverviewPage = lazy(() => import("@/pages/people/OverviewPage"));
const PeopleRequestsPage = lazy(() => import("@/pages/people/RequestsPage"));
const AttendanceRulesPage = lazy(() => import("@/pages/setup/attendance/AttendanceRulesPage"));
const AutomationsPage = lazy(() => import("@/pages/setup/attendance/AutomationsPage")); // People C2
const UpdatesPage = lazy(() => import("@/pages/updates/UpdatesPage")); // People C3
const FormsPage = lazy(() => import("@/pages/forms/FormsPage")); // People C4
const FormsManagePage = lazy(() => import("@/pages/forms/FormsManagePage"));
const HandbookPage = lazy(() => import("@/pages/handbook/HandbookPage"));
const SignPage = lazy(() => import("@/pages/sign/SignPage")); // People C4 part 2
const CoursesPage = lazy(() => import("@/pages/courses/CoursesPage"));
const DirectoryPage = lazy(() => import("@/pages/directory/DirectoryPage")); // People C5
const TodosPage = lazy(() => import("@/pages/todos/TodosPage"));
const KioskPage = lazy(() => import("@/pages/kiosk/KioskPage")); // People C2: the tablet at the door, outside the admin layout
const PrivacyPage = lazy(() => import("@/pages/public/PrivacyPage")); // public: the store listings need a policy URL (People PR 8)
const PayrollPage = lazy(() => import("@/pages/payroll/PayrollPage"));
const ProductionAutoAssigneesPage = lazy(
    () => import("@/pages/setup/production/ProductionAutoAssigneesPage"),
);
const ProductionStagesPage = lazy(
    () => import("@/pages/setup/production/ProductionStagesPage"),
);

// ── Finance module ───────────────────────────────────────────────────────────
const ExpensesPage = lazy(() => import("@/pages/expenses/ExpensesPage"));
const ExpenseDetailPage = lazy(
    () => import("@/pages/expenses/ExpenseDetailPage"),
);
const ExpenseCategoriesPage = lazy(
    () => import("@/pages/expenses/ExpenseCategoriesPage"),
);
const ExpenseSummaryPage = lazy(
    () => import("@/pages/expenses/ExpenseSummaryPage"),
);
const ImprestPage = lazy(() => import("@/pages/expenses/ImprestPage"));

// ── Finance module ───────────────────────────────────────────────────────────
const PaymentTransactionsPage = lazy(
    () => import("@/pages/finance/PaymentTransactionsPage"),
);

// ── Reports module ───────────────────────────────────────────────────────────
const ReportsPage        = lazy(() => import("@/pages/reports/ReportsPage"));
const SalesReportPage       = lazy(() => import("@/pages/reports/SalesReportPage"));
const CustomersReportPage   = lazy(() => import("@/pages/reports/CustomersReportPage"));
const InventoryReportPage   = lazy(() => import("@/pages/reports/InventoryReportPage"));
const ProductionReportPage  = lazy(() => import("@/pages/reports/ProductionReportPage"));
const ProcurementReportPage = lazy(() => import("@/pages/reports/ProcurementReportPage"));
const PerformanceReportPage = lazy(() => import("@/pages/reports/PerformanceReportPage"));
const DataQualityReportPage = lazy(() => import("@/pages/reports/DataQualityReportPage"));
const ExplorerReportPage = lazy(() => import("@/pages/reports/ExplorerReportPage"));
const FinancialReportPage   = lazy(() => import("@/pages/reports/FinancialReportPage"));
const ProductCostingReportPage = lazy(() => import("@/pages/reports/ProductCostingReportPage"));
const IntelligenceDashboard = lazy(() => import("@/pages/intelligence/IntelligenceDashboard"));

const ModulePlaceholder = lazy(
    (): Promise<{ default: React.ComponentType }> =>
        Promise.resolve({
            default: function Placeholder() {
                return (
                    <div className="flex flex-col items-center justify-center h-64 text-surface-400 gap-3">
                        <svg
                            className="w-12 h-12 opacity-30"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={1.5}
                        >
                            <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
                            />
                        </svg>
                        <div className="text-center">
                            <p className="text-sm font-medium text-surface-500">
                                Coming soon
                            </p>
                            <p className="text-xs text-surface-400 mt-1">
                                This module is under construction.
                            </p>
                        </div>
                    </div>
                );
            },
        }),
);

// ─── Query client config ──────────────────────────────────────────────────────

const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 30_000, // 30 s before refetch
            gcTime: 5 * 60_000, // 5 min cache
            refetchOnWindowFocus: true,
            retry: (failureCount, error) => {
                // Don't retry on 401/403/422. The client reshapes errors into
                // {message, errors, status}; reading error.response.status
                // found nothing, so these were retried every time.
                const status = (error as { status?: number }).status
                    ?? (error as { response?: { status: number } })?.response?.status;
                if (status && [401, 403, 422].includes(status)) return false;
                return failureCount < 2;
            },
        },
        mutations: {
            retry: false,
        },
    },
});

// ─── App ──────────────────────────────────────────────────────────────────────

function GlobalEventHandlers() {
    const clearAuth = useAuthStore((s) => s.clearAuth);

    useEffect(() => {
        const handler = () => {
            clearAuth();
            queryClient.clear();
        };
        window.addEventListener("auth:expired", handler);
        const clearExternalCache = () => queryClient.clear();
        window.addEventListener("auth:session-changing", clearExternalCache);
        window.addEventListener("auth:external-session-changed", clearExternalCache);
        return () => {
            window.removeEventListener("auth:expired", handler);
            window.removeEventListener("auth:session-changing", clearExternalCache);
            window.removeEventListener("auth:external-session-changed", clearExternalCache);
        };
    }, [clearAuth]);

    return null;
}

function PageLoader() {
    return (
        <div className="flex items-center justify-center h-64">
            <Spinner size="lg" />
        </div>
    );
}

/**
 * A report that moved keeps working at its old address (reports consolidation,
 * 2026-10-01): `to` may carry its own query (e.g. ?tab=unconfirmed); any other
 * parameters on the old link — dates, outlet — come along.
 */
function MovedReport({ to }: { to: string }) {
    const loc = useLocation();
    const [path, q = ""] = to.split("?");
    const sp = new URLSearchParams(loc.search);
    new URLSearchParams(q).forEach((v, k) => sp.set(k, v));
    const qs = sp.toString();
    return <Navigate to={qs ? `${path}?${qs}` : path} replace />;
}

export default function App() {
    // Detect public pages before React Router initialises so we can render
    // a minimal router (basename="/") instead of the full admin app.
    // Matches /pay/..., /track/..., /order/..., /handoff/..., /quote/... and their /admin/ Nginx-rewrite twins.
    // /order/{public_token} is the customer's durable receipt — public by design.
    const isPublicPage = /^\/(admin\/)?(pay|track|order|handoff|quote)\//.test(window.location.pathname);

    return (
        <QueryClientProvider client={queryClient}>
            {isPublicPage ? (
                /* ── Public pages: /pay/:token  and  /track/:token ─────────────────
                   basename="/" works whether the URL arrives as /pay/TOKEN (direct)
                   or /admin/pay/TOKEN (after the Nginx internal rewrite).           */
                <BrowserRouter basename="/">
                    <Routes>
                        <Route
                            path="/pay/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <PaymentLinkPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/quote/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <PublicQuotationPage />
                                </Suspense>
                            }
                        />
                        {/* The customer's own order: receipt when paid, checkout
                            when not. Durable — unlike /pay/:token it never expires. */}
                        <Route
                            path="/order/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <OrderPage />
                                </Suspense>
                            }
                        />
                        {/* Neema → hub bridge. Public route by necessity: it must
                            decide BEFORE any auth wall whether the viewer has a hub
                            session (→ admin page) or only the order's own token
                            (→ customer view). See HandoffPage. */}
                        <Route
                            path="/handoff/orders/:id"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <HandoffPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/admin/handoff/orders/:id"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <HandoffPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/admin/order/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <OrderPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/track/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <TrackingPage />
                                </Suspense>
                            }
                        />
                        {/* Nginx rewrite variants — /admin/pay/... and /admin/track/... */}
                        <Route
                            path="/admin/pay/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <PaymentLinkPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/admin/quote/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <PublicQuotationPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/admin/track/:token"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <TrackingPage />
                                </Suspense>
                            }
                        />
                    </Routes>
                </BrowserRouter>
            ) : (
                /* ── Admin app — all routes under /admin basename ─────────────── */
                <BrowserRouter basename={import.meta.env.BASE_URL}>
                    <GlobalEventHandlers />
                    {/* PIN lock, step-up, set-your-PIN (sign-in safety, Phase 4C) */}
                    <SecurityPrompts />

                    <Routes>
                        {/* Public */}
                        <Route path="/login" element={<LoginPage />} />
                        <Route path="/privacy" element={<Suspense fallback={<PageLoader />}><PrivacyPage /></Suspense>} />
                        <Route path="/kiosk" element={<Suspense fallback={<PageLoader />}><KioskPage /></Suspense>} />
                        <Route path="/" element={<HomeRedirect />} />

                        {/* Protected - all wrapped in AdminLayout */}
                        <Route
                            element={
                                <RequireAuth>
                                    <AdminLayout />
                                </RequireAuth>
                            }
                        >
                        <Route
                            path="/dashboard"
                            element={
                                <ProtectedRoute permission="dashboard.view">
                                    <DashboardPage />
                                </ProtectedRoute>
                            }
                        />
                        {/* ── Procurement ──────────────────────────────────── */}
                        <Route
                            path="/procurement/suppliers"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <SuppliersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement/purchase-orders"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PurchaseOrdersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement/purchase-orders/:id"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PurchaseOrderDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement/goods-receipt"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <GoodsReceiptPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement/goods-receipt/:id"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <GoodsReceiptDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement/returns"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PurchaseReturnsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement/returns/:id"
                            element={
                                <ProtectedRoute permission="procurement.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PurchaseReturnDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/procurement"
                            element={
                                <Navigate
                                    to="/procurement/purchase-orders"
                                    replace
                                />
                            }
                        />
                        <Route
                            path="/procurement/*"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ModulePlaceholder />
                                </Suspense>
                            }
                        />
                        {/* ── Sales / Orders ────────────────────────────────── */}
                        <Route path="/sales/search" element={
                            <ProtectedRoute anyOf={["orders.view", "quotations.view"]}>
                                <Suspense fallback={<PageLoader />}><SalesSearchPage /></Suspense>
                            </ProtectedRoute>
                        } />
                        <Route
                            path="/sales/orders"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OrdersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/pending-queue"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PendingQueuePage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* Channel-scoped order views (Sales nav). Distinct paths so
                            they don't collide with /sales/orders/:id. */}
                        <Route
                            path="/sales/pos-orders"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OrdersPage channel="till" />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/online-orders"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OrdersPage channel="web" />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/quoted-orders"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OrdersPage channel="quoted" />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/whatsapp-orders"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OrdersPage channel="chat" />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/orders/:id"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OrderDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/customers"
                            element={
                                <ProtectedRoute permission="customers.view">
                                <Suspense fallback={<PageLoader />}>
                                    <CustomersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/customers/:id"
                            element={
                                <ProtectedRoute permission="customers.view">
                                <Suspense fallback={<PageLoader />}>
                                    <CustomerDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/quotations"
                            element={
                                <ProtectedRoute permission="quotations.view">
                                <Suspense fallback={<PageLoader />}>
                                    <QuotationsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/invoices"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <InvoicesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/interest-carts"
                            element={
                                <ProtectedRoute permission="orders.view">
                                <Suspense fallback={<PageLoader />}>
                                    <InterestCartsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/shipments"
                            element={
                                <ProtectedRoute permission="shipment.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ShipmentsListPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/shipments/:id"
                            element={
                                <ProtectedRoute permission="shipment.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ShipmentDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/sales/*"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ModulePlaceholder />
                                </Suspense>
                            }
                        />
                        {/* ── POS ───────────────────────────────────────────── */}
                        <Route
                            path="/pos"
                            element={
                                <ProtectedRoute permission="pos.access">
                                <Suspense fallback={<PageLoader />}>
                                    <PosPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/pos/eod-reports"
                            element={
                                // pos.eod_review, matching the API: finance
                                // reviews takings without holding a till.
                                <ProtectedRoute permission="pos.eod_review">
                                <Suspense fallback={<PageLoader />}>
                                    <EodReportsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/pos/tills"
                            element={
                                // The gate the API's tills group uses: a cashier
                                // (her own tills), or a back-office key —
                                // finance reconciles without holding a till.
                                <ProtectedRoute anyOf={["pos.access", "pos.tills_view_all", "pos.reconcile", "pos.till_correction"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <TillsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/pos/outstanding-balances"
                            element={
                                <ProtectedRoute permission="receivables.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OutstandingBalancesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/pos/eod-settings"
                            element={
                                <ProtectedRoute allOf={["pos.access", "settings.edit"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <EodReportSettingsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/pos/*"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ModulePlaceholder />
                                </Suspense>
                            }
                        />
                        {/* ── Production ────────────────────────────────────── */}
                        <Route
                            path="/production"
                            element={<Navigate to="/production/orders" replace />}
                        />
                        <Route
                            path="/production/orders"
                            element={
                                <ProtectedRoute permission="production.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionOrdersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/orders/:id"
                            element={
                                <ProtectedRoute permission="production.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionOrderDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/wip"
                            element={
                                <ProtectedRoute permission="production.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionWIPPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/bom"
                            element={
                                <ProtectedRoute permission="production.view_bom">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionBOMPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/qc"
                            element={
                                <ProtectedRoute anyOf={["production.submit_qc", "production.approve_qc"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionQCPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/my-tasks"
                            element={
                                <ProtectedRoute permission="production.worker">
                                <Suspense fallback={<PageLoader />}>
                                    <TailorWorkspacePage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/calendar"
                            element={
                                <ProtectedRoute permission="production.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionCalendarPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/production/*"
                            element={<Navigate to="/production/orders" replace />}
                        />
                        {/* ── Inventory ─────────────────────────────────────── */}
                        <Route
                            path="/inventory/stock-levels"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <StockLevelsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/serials"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductSerialsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/adjustments"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <StockAdjustmentsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/adjustments/:id"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <StockAdjustmentDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/materials"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <RawMaterialsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/transfers"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <StockTransfersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/transfers/:id"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <StockTransferDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/low-stock"
                            element={
                                <ProtectedRoute permission="inventory.view">
                                <Suspense fallback={<PageLoader />}>
                                    <LowStockAlertsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/inventory/*"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ModulePlaceholder />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/approvals"
                            element={
                                <ProtectedRoute anyOf={["procurement.approve", "inventory.approve", "expenses.approve", "approvals.finance_sign", "payments.void", "payments.reassign", "payments.approve_international", "payments.request_void", "payments.request_reassign", "procurement.create", "inventory.adjust", "inventory.transfer", "expenses.create", "products.edit", "products.edit_cost", "orders.set_deposit", "settings.financial_propose", "settings.pricing_rate_propose"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <ApprovalsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/notifications"
                            element={
                                <ProtectedRoute permission="notifications.view">
                                <Suspense fallback={<PageLoader />}>
                                    <NotificationsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/comms"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <CommsHub />
                                </Suspense>
                            }
                        />
                        {/* Time clock: ungated like Messages — /time-clock checks no
                            permission; every staff member clocks in. */}
                        <Route
                            path="/me/clock"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ClockPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/me/shifts"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ShiftsPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/roster"
                            element={
                                <ProtectedRoute permission="attendance.view_team">
                                <Suspense fallback={<PageLoader />}>
                                    <RosterPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/me/leave"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <MyLeavePage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/leave"
                            element={
                                <ProtectedRoute permission="attendance.view_team">
                                <Suspense fallback={<PageLoader />}>
                                    <LeaveAdminPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/me/timesheet"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <MyTimesheetPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/timesheets"
                            element={
                                <ProtectedRoute anyOf={["attendance.view_team", "timesheets.lock"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <TimesheetsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/me/payslips"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <MyPayslipsPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/me/advances"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <MyAdvancesPage />
                                </Suspense>
                            }
                        />
                        <Route path="/me" element={<Suspense fallback={<PageLoader />}><MePage /></Suspense>} />
                        <Route path="/updates" element={<Suspense fallback={<PageLoader />}><UpdatesPage /></Suspense>} />
                        <Route path="/updates/:id" element={<Suspense fallback={<PageLoader />}><UpdatesPage /></Suspense>} />
                        <Route path="/forms" element={<Suspense fallback={<PageLoader />}><FormsPage /></Suspense>} />
                        <Route path="/handbook" element={<Suspense fallback={<PageLoader />}><HandbookPage /></Suspense>} />
                        <Route path="/handbook/:id" element={<Suspense fallback={<PageLoader />}><HandbookPage /></Suspense>} />
                        <Route path="/me/sign" element={<Suspense fallback={<PageLoader />}><SignPage /></Suspense>} />
                        <Route path="/me/sign/:id" element={<Suspense fallback={<PageLoader />}><SignPage /></Suspense>} />
                        <Route path="/courses" element={<Suspense fallback={<PageLoader />}><CoursesPage /></Suspense>} />
                        <Route path="/courses/:id" element={<Suspense fallback={<PageLoader />}><CoursesPage /></Suspense>} />
                        <Route path="/colleagues" element={<Suspense fallback={<PageLoader />}><DirectoryPage /></Suspense>} />
                        <Route path="/todos" element={<Suspense fallback={<PageLoader />}><TodosPage /></Suspense>} />
                        <Route path="/people/forms" element={<ProtectedRoute permission="forms.manage"><Suspense fallback={<PageLoader />}><FormsManagePage /></Suspense></ProtectedRoute>} />
                        <Route path="/people/overview" element={<ProtectedRoute permission="attendance.view_team"><Suspense fallback={<PageLoader />}><PeopleOverviewPage /></Suspense></ProtectedRoute>} />
                        <Route path="/people/requests" element={<ProtectedRoute permission="attendance.view_team"><Suspense fallback={<PageLoader />}><PeopleRequestsPage /></Suspense></ProtectedRoute>} />
                        <Route path="/settings/attendance-rules" element={<ProtectedRoute permission="attendance.view_team"><Suspense fallback={<PageLoader />}><AttendanceRulesPage /></Suspense></ProtectedRoute>} />
                        <Route path="/settings/automations" element={<ProtectedRoute permission="attendance.view_team"><Suspense fallback={<PageLoader />}><AutomationsPage /></Suspense></ProtectedRoute>} />
                        <Route
                            path="/payroll"
                            element={
                                <ProtectedRoute permission="payroll.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PayrollPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/comms/:channelId"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <CommsHub />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/settings/production/auto-assignees"
                            element={
                                <ProtectedRoute permission="production.configure_auto_assignees">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionAutoAssigneesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/production/stages"
                            element={
                                <ProtectedRoute permission="production.configure_auto_assignees">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionStagesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* ── Finance / Expenses ────────────────────────────── */}
                        <Route
                            path="/expenses"
                            element={
                                <ProtectedRoute permission="expenses.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ExpensesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/expenses/analytics"
                            element={
                                <ProtectedRoute permission="expenses.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ExpenseSummaryPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/expenses/settings"
                            element={
                                <ProtectedRoute permission="expenses.budgets">
                                <Suspense fallback={<PageLoader />}>
                                    <ExpenseCategoriesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/expenses/imprest"
                            element={
                                <ProtectedRoute permission="expenses.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ImprestPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/expenses/:id"
                            element={
                                <ProtectedRoute permission="expenses.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ExpenseDetailPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* ── Finance ──────────────────────────────────────── */}
                        <Route
                            path="/finance/transactions"
                            element={
                                <ProtectedRoute permission="payments.transactions">
                                <Suspense fallback={<PageLoader />}>
                                    <PaymentTransactionsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* ── Reports & Analytics ───────────────────────────── */}
                        {/* One permission per page (Phase 3A) — lib/reportPages.ts. */}
                        <Route
                            path="/reports"
                            element={
                                <ProtectedRoute permission="reports.executive">
                                <Suspense fallback={<PageLoader />}>
                                    <ReportsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* Unconfirmed orders are a tab of Sales & Orders now */}
                        <Route path="/reports/order-pipeline" element={<MovedReport to="/reports/sales?tab=unconfirmed" />} />
                        <Route
                            path="/reports/sales"
                            element={
                                <ProtectedRoute permission="reports.sales">
                                <Suspense fallback={<PageLoader />}>
                                    <SalesReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/customers"
                            element={
                                <ProtectedRoute permission="reports.customers">
                                <Suspense fallback={<PageLoader />}>
                                    <CustomersReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/inventory"
                            element={
                                <ProtectedRoute permission="reports.inventory">
                                <Suspense fallback={<PageLoader />}>
                                    <InventoryReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/production"
                            element={
                                <ProtectedRoute permission="reports.production">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductionReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/procurement"
                            element={
                                <ProtectedRoute permission="reports.procurement">
                                <Suspense fallback={<PageLoader />}>
                                    <ProcurementReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* Finance & Cash: reports.financial, as its data has long required
                            (the old route admitted reports.view, who then met 403s). */}
                        <Route
                            path="/reports/finance"
                            element={
                                <ProtectedRoute permission="reports.financial">
                                <Suspense fallback={<PageLoader />}>
                                    <FinancialReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route path="/reports/financial" element={<MovedReport to="/reports/finance" />} />
                        <Route
                            path="/reports/performance"
                            element={
                                <ProtectedRoute permission="reports.performance">
                                <Suspense fallback={<PageLoader />}>
                                    <PerformanceReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/explorer"
                            element={
                                <ProtectedRoute permission="reports.explorer">
                                <Suspense fallback={<PageLoader />}>
                                    <ExplorerReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/data-quality"
                            element={
                                <ProtectedRoute permission="reports.data_quality">
                                <Suspense fallback={<PageLoader />}>
                                    <DataQualityReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/reports/production/costing/:id"
                            element={
                                <ProtectedRoute allOf={["reports.production", "reports.financial"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <ProductCostingReportPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* ── Business Intelligence & Signals (was /intelligence) ── */}
                        <Route path="/intelligence" element={<MovedReport to="/reports/signals" />} />
                        <Route path="/intelligence/geography" element={<MovedReport to="/reports/customers?tab=geography" />} />
                        <Route path="/intelligence/channels" element={<MovedReport to="/reports/customers?tab=channels" />} />
                        <Route
                            path="/reports/signals"
                            element={
                                <ProtectedRoute permission="reports.signals">
                                <Suspense fallback={<PageLoader />}>
                                    <IntelligenceDashboard />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />

                        {/* ── Catalogue ─────────────────────────────────────── */}
                        <Route
                            path="/catalogue/products"
                            element={
                                <ProtectedRoute permission="products.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/catalogue/products/new"
                            element={
                                <ProtectedRoute permission="products.create">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductFormPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/catalogue/products/clips"
                            element={
                                <ProtectedRoute permission="products.edit_any">
                                <Suspense fallback={<PageLoader />}>
                                    <BulkClipsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/catalogue/products/:id"
                            element={
                                <ProtectedRoute permission="products.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductFormPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/catalogue/categories"
                            element={
                                <ProtectedRoute permission="products.view">
                                <Suspense fallback={<PageLoader />}>
                                    <CategoriesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/catalogue/*"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ModulePlaceholder />
                                </Suspense>
                            }
                        />
                        {/* ── Setup / Settings ──────────────────────────────── */}
                        <Route
                            path="/settings/business"
                            element={
                                <ProtectedRoute permission="settings.view">
                                <Suspense fallback={<PageLoader />}>
                                    <BusinessSettingsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/countries"
                            element={
                                <ProtectedRoute anyOf={["settings.view", "setup.technical"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <CountriesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/currencies"
                            element={
                                <ProtectedRoute anyOf={["settings.view", "settings.financial_propose", "settings.pricing_rate_propose"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <CurrenciesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/languages"
                            element={
                                <ProtectedRoute anyOf={["settings.view", "setup.technical"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <LanguagesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/taxes"
                            element={
                                <ProtectedRoute anyOf={["settings.view", "settings.financial_propose"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <TaxRatesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/outlets"
                            element={
                                <ProtectedRoute permission="outlets.view">
                                <Suspense fallback={<PageLoader />}>
                                    <OutletsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/attendance"
                            element={
                                <ProtectedRoute permission="attendance.view_team">
                                <Suspense fallback={<PageLoader />}>
                                    <AttendancePage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* People (PR 2): employee files are hr.view; holidays are
                            read by everyone and edited by hr.edit. */}
                        <Route
                            path="/people"
                            element={
                                <ProtectedRoute permission="hr.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PeoplePage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/people/:id"
                            element={
                                <ProtectedRoute permission="hr.view">
                                <Suspense fallback={<PageLoader />}>
                                    <PersonPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/holidays"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <HolidaysPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/settings/payment-methods"
                            element={
                                <ProtectedRoute anyOf={["settings.view", "settings.financial_propose"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <PaymentMethodsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/roles"
                            element={
                                <ProtectedRoute permission="roles.view">
                                <Suspense fallback={<PageLoader />}>
                                    <RolesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/users"
                            element={
                                <ProtectedRoute permission="users.view">
                                <Suspense fallback={<PageLoader />}>
                                    <UsersPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* The API is the super_admin's by role (owner.only). */}
                        <Route
                            path="/settings/discount-limits"
                            element={
                                <ProtectedRoute superAdminOnly>
                                <Suspense fallback={<PageLoader />}>
                                    <DiscountLimitsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/activity-logs"
                            element={
                                <ProtectedRoute superAdminOnly>
                                <Suspense fallback={<PageLoader />}>
                                    <ActivityLogsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        {/* Download approval: every staff member has "My downloads"; the
                            approvals page checks the server's capabilities itself (owner +
                            delegates — not a role or permission). */}
                        <Route
                            path="/settings/my-downloads"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <MyDownloadsPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/settings/downloads"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <DownloadApprovalsPage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/settings/trash"
                            element={
                                <ProtectedRoute permission="settings.manage">
                                <Suspense fallback={<PageLoader />}>
                                    <TrashPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/database"
                            element={
                                <ProtectedRoute superAdminOnly>
                                <Suspense fallback={<PageLoader />}>
                                    <DatabaseManagementPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/profile"
                            element={
                                <Suspense fallback={<PageLoader />}>
                                    <ProfilePage />
                                </Suspense>
                            }
                        />
                        <Route
                            path="/settings/shipping"
                            element={
                                <ProtectedRoute anyOf={["settings.view", "setup.technical"]}>
                                <Suspense fallback={<PageLoader />}>
                                    <ShippingSettingsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/marketing/seasons"
                            element={
                                <ProtectedRoute permission="marketing.view">
                                <Suspense fallback={<PageLoader />}>
                                    <SeasonsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/marketing/campaigns"
                            element={
                                <ProtectedRoute permission="marketing.view">
                                <Suspense fallback={<PageLoader />}>
                                    <CampaignsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/home-front/home"
                            element={
                                <ProtectedRoute permission="marketing.view">
                                <Suspense fallback={<PageLoader />}>
                                    <HomeContentPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/home-front/products"
                            element={
                                <ProtectedRoute permission="marketing.view">
                                <Suspense fallback={<PageLoader />}>
                                    <ProductPagesPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/insights"
                            element={
                                <ProtectedRoute permission="reports.customers">
                                <Suspense fallback={<PageLoader />}>
                                    <InsightsPage />
                                </Suspense>
                                </ProtectedRoute>
                            }
                        />
                        <Route
                            path="/settings/*"
                            element={
                                <Navigate to="/settings/business" replace />
                            }
                        />
                        {/* Catch-all → the user's own home page (lib/homePath) */}
                        <Route path="*" element={<HomeRedirect />} />
                    </Route>
                </Routes>

                <ToastContainer />
                </BrowserRouter>
            )}

            {import.meta.env.DEV && (
                <ReactQueryDevtools buttonPosition="bottom-left" />
            )}
        </QueryClientProvider>
    );
}
