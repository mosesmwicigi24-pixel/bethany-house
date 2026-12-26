<?php

use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;
use App\Http\Controllers\Api\{
    AuthController,
    AccountSecurityController,
    UserSecurityController,
    ProductController,
    CategoryController,
    OrderController,
    CustomerController,
    QuotationController,
    InvoiceController,
    InventoryController,
    OutletController,
    PosController,
    TillController,
    ProductionController,
    ProductSerialController,
    PurchaseOrderController,
    SupplierController,
    PaymentController,
    ShippingController,
    ReportController,
    UserController,
    SettingController,
    ProductReviewController,
    RoleController,
    PermissionController,
    AuditLogController,
    DownloadRequestController,
    ImprestController,
    ShipmentController,
    ReturnController,
    ContentPageController,
    LanguageController,
    CurrencyController,
    CountryController,
    TaxRateController,
    PaymentMethodController,
    ProductStageController,
    ProfileController,
    DashboardController,
    ChannelController,
    CommentController,
    BomController,
    StockLevelsController,
    StockTransfersController,
    StockAdjustmentsController,
    PaymentApprovalController,
    NotificationController,
    PublicPaymentController,
    PublicQuotationController,
    ExpenseController,
    EnhancedReportController,
    PushController,
    GlobalSearchController,
    IntelligenceController,
    DocumentPdfController,
    ReportPdfController,
    TimeClockController,
    TrashController,
    DatabaseManagementController
};

// ── Health check - unauthenticated, used by Docker healthcheck ───────────────
Route::get('/health', fn () => response()->json(['status' => 'ok', 'timestamp' => now()->toIso8601String()]));

Route::post('/broadcasting/auth', function (Request $request) {
    return \Illuminate\Support\Facades\Broadcast::auth($request);
})->middleware('auth:sanctum');

Route::prefix('v1')->group(function () {

    Route::put('/neema/contacts/{person}', [\App\Http\Controllers\Api\NeemaContactController::class, 'sync'])
        ->whereUuid('person')->middleware('throttle:60,1');

    // ═══ PASSWORD RECOVERY (public) ══════════════════════════════════════════

    // ── Claude connector (owner, 2026-12-07) ─────────────────────────────────
    // A small MCP server: the owner's Claude reads the Hub's reports. Only a
    // connector token is answered (checked in the controller), it reads and
    // never writes, and that token opens no other route
    // (ConnectorTokensStayAtTheConnector).
    Route::post('/mcp', [\App\Http\Controllers\Api\ConnectorController::class, 'mcp'])
        ->middleware(['auth:sanctum', 'throttle:60,1']);
    Route::get('/mcp', [\App\Http\Controllers\Api\ConnectorController::class, 'noStream']);

    Route::prefix('auth')->middleware('throttle:auth')->group(function () {
        Route::post('/forgot-password',  [AuthController::class, 'forgotPassword']);
        Route::post('/reset-password',   [AuthController::class, 'resetPassword']);
    });

    // ═══ REACT ADMIN AUTHENTICATION ══════════════════════════════════════════

    Route::prefix('admin/auth')->middleware('throttle:auth')->group(function () {
        Route::post('/login',           [AuthController::class, 'adminLogin']);
        Route::post('/forgot-password', [AuthController::class, 'forgotPassword']);
        Route::post('/reset-password',  [AuthController::class, 'resetPassword']);
        Route::post('/2fa/verify',      [AuthController::class, 'adminVerify2fa']);
        // Staged 2FA rollout (Phase 4C): the role requires 2FA and it is not
        // on yet — set it up before any session is issued. Proof = the
        // setup token the password step returned.
        Route::post('/2fa/setup',         [AuthController::class, 'adminSetup2fa']);
        Route::post('/2fa/setup/confirm', [AuthController::class, 'adminConfirm2faSetup']);

        Route::middleware(['auth:sanctum', 'throttle:api'])->group(function () {
            Route::post('/2fa/enable',  [AuthController::class, 'enable2FA']);
            // Confirms a TOTP code and activates 2FA on the already-
            // authenticated account (profile security settings flow).
            // Distinct from the pre-auth '/2fa/verify' above, which is
            // adminVerify2fa - that one verifies the *login* challenge for a
            // user who doesn't have a session yet and expects a user_id in
            // the body instead of relying on the bearer token.
            Route::post('/2fa/confirm', [AuthController::class, 'verify2FA']);
            Route::post('/2fa/disable', [AuthController::class, 'disable2FA']);
        });
    });

    // ═══ THE SIGNED-IN SESSION ═══════════════════════════════════════════════
    // Outside the throttle:auth group above (5/min per IP). That limiter is
    // for guessing passwords and codes; these two need a valid token and
    // guess nothing. Every page load calls /me, so inside it a shop of
    // tablets behind one address shared 5 page loads a minute, and the
    // sixth showed "Can't reach Bethany House" (Production Cycle 9). A queued
    // sign-out (offlineQueue.ts) spent the same allowance. The per-user
    // throttle:api limit (120/min) still applies.
    Route::prefix('admin/auth')->middleware(['auth:sanctum', 'throttle:api'])->group(function () {
        Route::post('/logout',      [AuthController::class, 'logout']);
        Route::get('/me',           [AuthController::class, 'adminMe']);
    });

    // ═══ SIGN-IN SAFETY — the signed-in person (Phase 4C) ════════════════════
    // Outside the throttle:auth group above (5/min per IP): each has its own
    // per-account limiter, and the PIN unlock must work for a shop full of
    // clerks behind one address. pin/unlock is the one route a PIN-locked
    // session may call (App\Services\Auth\SessionPolicy).
    Route::prefix('admin/auth')->middleware(['auth:sanctum', 'throttle:api', 'ensure.staff'])->group(function () {
        Route::post('/step-up',             [AccountSecurityController::class, 'stepUp']);
        // Step-up with a passkey (Touch ID / Face ID / security key): options, then the signed answer.
        Route::post('/step-up/passkey/options', [\App\Http\Controllers\Api\PasskeyController::class, 'stepUpOptions']);
        Route::post('/step-up/passkey',         [\App\Http\Controllers\Api\PasskeyController::class, 'stepUp']);
        Route::post('/pin/unlock',          [AccountSecurityController::class, 'unlock']);
        // Sliding renewal for native clients (native apps Step 2): a new token for
        // the same session, inside the role's limits; the old one is revoked.
        Route::post('/renew',               [AuthController::class, 'renew']);
        Route::post('/2fa/recovery-codes',  [AccountSecurityController::class, 'regenerateRecoveryCodes'])
            ->middleware('step.up');
    });

    // ═══ PUBLIC PAYMENT LINK (no auth) ═══════════════════════════════════════
    // Phase 1 - customer-facing payment page served at /pay/{token}

    Route::prefix('pay')->middleware('throttle:60,1')->group(function () {
        Route::get('/{token}',                 [PublicPaymentController::class, 'show']);
        Route::post('/{token}/initiate',       [PublicPaymentController::class, 'initiate']);
        Route::get('/{token}/status',          [PublicPaymentController::class, 'status']);
        // The buyer's choice of currency (USD or their own), before paying.
        Route::post('/{token}/currency',       [PublicPaymentController::class, 'chooseCurrency'])->middleware('throttle:10,1');
        Route::post('/{token}/mpesa-callback', [PublicPaymentController::class, 'mpesaCallback']);
        Route::post('/{token}/upload-proof',   [PublicPaymentController::class, 'uploadProof']);
        Route::post('/{token}/mpesa-confirm',  [PublicPaymentController::class, 'confirmMpesa']);
        Route::post('/{token}/paystack-verify', [PublicPaymentController::class, 'verifyPaystack']);
    });

    // ═══ MESSAGE BANNER BUTTONS (owner, 2026-11-04) ═════════════════════════
    // Acknowledge / dismiss from the system banner, with no session: the link
    // is signed for one person, conversation and message (Comms\PushActions).
    Route::post('/push-actions/channels/{id}/{action}', [\App\Http\Controllers\Api\ChannelController::class, 'pushAction'])
        ->whereNumber('id')->whereIn('action', ['acknowledge', 'dismiss'])
        ->middleware(['signed:relative', 'throttle:60,1'])->name('push-actions.channel');

    // ═══ SIGNED ATTACHMENT LINKS (role hardening 4D) ═════════════════════════
    // Issued for ≤5 minutes by the console's attachment endpoints AFTER their
    // parent-record check (App\Support\SignedFiles). The signature is the only
    // check here — an unsigned, altered or expired link is a 403.
    Route::prefix('files')->middleware(['signed:relative', 'throttle:120,1'])->group(function () {
        $files = \App\Http\Controllers\Api\SignedFileController::class;
        Route::get('/payment-proofs/{payment}',         [$files, 'paymentProof'])->whereNumber('payment')->name('files.payment-proof');
        Route::get('/shipment-attachments/{attachment}', [$files, 'shipmentAttachment'])->whereNumber('attachment')->name('files.shipment-attachment');
        Route::get('/expense-receipts/{expense}',        [$files, 'expenseReceipt'])->whereNumber('expense')->name('files.expense-receipt');
        Route::get('/expense-attachments/{attachment}', [$files, 'expenseAttachment'])->whereNumber('attachment')->name('files.expense-attachment');
        Route::get('/channel-attachments',               [$files, 'channelAttachment'])->name('files.channel-attachment');
        Route::get('/staff-documents/{document}',        [$files, 'staffDocument'])->whereNumber('document')->name('files.staff-document');
        Route::get('/attendance-photos/{entry}/{which}', [$files, 'attendancePhoto'])->whereNumber('entry')->whereIn('which', ['in', 'out'])->name('files.attendance-photo');
        Route::get('/update-photos/{post}',              [$files, 'updatePhoto'])->whereNumber('post')->name('files.update-photo');
        Route::get('/form-files/{submission}/{key}',     [$files, 'formFile'])->whereNumber('submission')->where('key', '[a-z0-9_]+')->name('files.form-file');
    });

    // ═══ PUBLIC ORDER PAGE (no auth) ═════════════════════════════════════════
    // /order/{public_token} — the customer's own view of ONE order: the receipt
    // when it is paid, the checkout when it is not. Keyed on the order's durable
    // public_token, NEVER on an id or an order number (see PublicOrderController
    // for why that distinction is the whole security model here).
    Route::prefix('order')->middleware('throttle:60,1')->group(function () {
        Route::get('/{token}',              [\App\Http\Controllers\Api\PublicOrderController::class, 'show']);
        Route::post('/{token}/pay-session', [\App\Http\Controllers\Api\PublicOrderController::class, 'startPayment']);
    });

    // ═══ PUBLIC QUOTATION LINK (no auth) ═════════════════════════════════════
    // Customer-facing quote page served at /quote/{token}.
    Route::prefix('quote')->middleware('throttle:60,1')->group(function () {
        Route::get('/{token}',         [PublicQuotationController::class, 'show']);
        Route::post('/{token}/accept', [PublicQuotationController::class, 'accept']);
    });

    // ═══ PUBLIC APIS ══════════════════════════════════════════════════════════

    // StripsInternalCost: no public response may carry what a product cost us.
    Route::middleware(['throttle:public-api', 'api.key:optional', \App\Http\Middleware\StripsInternalCost::class])->group(function () {

        Route::prefix('products')->group(function () {
            Route::get('/',             [ProductController::class, 'index']);
            Route::get('/featured',     [ProductController::class, 'featured']);
            Route::get('/new-arrivals', [ProductController::class, 'newArrivals']);
            // /search MUST precede /{slug} — the wildcard was capturing it, so
            // GET /products/search 404'd ("no product with slug search") since launch.
            Route::get('/search',       [ProductController::class, 'search'])
                ->middleware('throttle:search')->withoutMiddleware('throttle:public-api');
            Route::get('/{slug}',       [ProductController::class, 'show']);
            Route::get('/{id}/variants', [ProductController::class, 'variants']);
            Route::get('/{id}/reviews', [ProductReviewController::class, 'index']);
            Route::get('/reviews/{id}', [ProductReviewController::class, 'show']);
        });

        Route::prefix('categories')->group(function () {
            Route::get('/',              [CategoryController::class, 'index']);
            Route::get('/{slug}',        [CategoryController::class, 'show']);
            Route::get('/{id}/products', [CategoryController::class, 'products']);
        });

        Route::prefix('pages')->group(function () {
            Route::get('/',       [ContentPageController::class, 'index']);
            Route::get('/{slug}', [ContentPageController::class, 'show']);
        });

        Route::prefix('shipping')->group(function () {
            Route::post('/calculate',          [ShippingController::class, 'calculate']);
            Route::get('/zones',               [ShippingController::class, 'zones']);
            Route::get('/pickup-locations',    [ShippingController::class, 'pickupLocations']);
            Route::get('/available-countries', [ShippingController::class, 'availableCountries']);
        });

        Route::prefix('countries')->group(function () {
            Route::get('/',       [CountryController::class, 'index']);
            Route::get('/{code}', [CountryController::class, 'show']);
        });

        Route::get('/payment-methods', [PaymentMethodController::class, 'available']);

        // Storefront guest checkout bridge — one-shot online order with items,
        // guest customer details and made-to-order measurements. See
        // StorefrontCheckoutController for the full contract.
        Route::post('/storefront/orders', [\App\Http\Controllers\Api\StorefrontCheckoutController::class, 'store'])
            ->middleware('throttle:storefront-checkout');
        Route::get('/storefront/orders/{token}', [\App\Http\Controllers\Api\StorefrontCheckoutController::class, 'status']);

        // Neema assistant bridge — lead capture + shipping estimate. Called
        // server-side by the storefront only; docs/HUB_CONTRACT.md. Idempotent
        // lead on client_request_id; optional X-Storefront-Key gate.
        Route::post('/storefront/leads', [\App\Http\Controllers\Api\StorefrontLeadController::class, 'store'])
            ->middleware('throttle:30,1');
        Route::get('/storefront/shipping/estimate', [\App\Http\Controllers\Api\StorefrontLeadController::class, 'shippingEstimate'])
            ->middleware('throttle:60,1');

        // Buying patterns for the storefront — "frequently bought together"
        // and best sellers, mined from recognised sales (HUB_CONTRACT §9).
        // Published-product slugs only: no customer, count or amount.
        Route::get('/storefront/insights', [\App\Http\Controllers\Api\StorefrontInsightsController::class, 'index'])
            ->middleware('throttle:60,1');

        // Interest ledger — the cross-channel cart (HUB_CONTRACT §7). The
        // storefront upserts every Neema cart here keyed on its BH-XXXX token
        // (the one the WhatsApp handoff message carries); neema-ai reads the
        // same rows to resume a cart and transitions the outcome when it
        // closes. Server-side callers only; same optional X-Storefront-Key
        // gate as the leads bridge. Pipeline truth — never revenue.
        Route::post('/storefront/interest-carts', [\App\Http\Controllers\Api\StorefrontInterestCartController::class, 'store'])
            ->middleware('throttle:60,1');
        Route::get('/storefront/interest-carts', [\App\Http\Controllers\Api\StorefrontInterestCartController::class, 'lookup'])
            ->middleware('throttle:60,1');
        Route::patch('/storefront/interest-carts/{token}', [\App\Http\Controllers\Api\StorefrontInterestCartController::class, 'transition'])
            ->middleware('throttle:30,1');

        // Product reviews for the storefront (HUB_CONTRACT §8): the rating
        // summary and approved reviews out, moderated customer reviews in —
        // keyed to the hub product by slug (a garment's variants share one
        // rating). Same optional X-Storefront-Key gate as the leads bridge;
        // nothing is public until approved in Customers → Reviews & Ratings.
        Route::get('/storefront/products/{slug}/reviews', [\App\Http\Controllers\Api\StorefrontProductReviewController::class, 'index'])
            ->middleware('throttle:120,1');
        Route::post('/storefront/products/{slug}/reviews', [\App\Http\Controllers\Api\StorefrontProductReviewController::class, 'store'])
            ->middleware('throttle:30,1');

        // Passwordless "Find my orders": a one-time code (WhatsApp / email) then
        // a 24h cache-backed session. Never gates checkout — pure lookup. See
        // StorefrontLookupController.
        Route::post('/storefront/otp/request', [\App\Http\Controllers\Api\StorefrontLookupController::class, 'requestCode'])
            ->middleware('throttle:6,1');
        Route::post('/storefront/otp/verify', [\App\Http\Controllers\Api\StorefrontLookupController::class, 'verifyCode'])
            ->middleware('throttle:12,1');
        Route::get('/storefront/my-orders', [\App\Http\Controllers\Api\StorefrontLookupController::class, 'myOrders'])
            ->middleware('throttle:30,1');

        Route::prefix('settings')->group(function () {
            Route::get('/languages', [SettingController::class, 'languages']);
            Route::get('/currencies', [SettingController::class, 'currencies']);
            Route::get('/app-info',  [SettingController::class, 'appInfo']);
        });

        // Storefront seasonal skin — the active liturgical season (subtle palette
        // + motif) and its Blessed Friday campaign. Read by the storefront (ISR)
        // to theme itself; returns { season: null } out of season → default look.
        Route::get('/site/theme', [\App\Http\Controllers\Api\SiteController::class, 'theme']);
        // Storefront marketing content blocks (hero slider, promo strips, etc.) —
        // active banners grouped by position. Read by the storefront (ISR); an
        // empty slot falls back to the storefront's built-in content.
        Route::get('/site/content', [\App\Http\Controllers\Api\BannerController::class, 'content']);
        // Storefront visit beacon — country + device only, no IP. Powers Insights.
        Route::post('/site/track', [\App\Http\Controllers\Api\AnalyticsController::class, 'track'])
            ->middleware('throttle:120,1');
    });

    // ═══ AUTHENTICATED ROUTES ═════════════════════════════════════════════════

    Route::middleware(['auth:sanctum', 'throttle:api'])->group(function () {

        // ═══ COMMUNICATIONS - all authenticated staff ════════════════════
        // Comments, channels, notifications and the sidebar badge count are
        // accessible to every role (admin, tailor, pos_clerk, etc.) because
        // all staff members can receive messages and notifications.

        Route::prefix('admin')->middleware(['throttle:admin-api', 'ensure.staff'])->group(function () {

            // sidebar-badges stays open to all staff: it drives the nav badge
            // counts for every role, and its figures are already partly
            // user-scoped (a tailor's row filters on assigned_to).
            Route::get('/sidebar-badges', [DashboardController::class, 'sidebarBadges']);
            // dashboard.view exists in the catalogue and was never consulted,
            // so this endpoint answered to any authenticated user.
            Route::get('/dashboard',      [DashboardController::class, 'index'])
                ->middleware('permission:dashboard.view,sanctum');

            // ── In-App Notifications ─────────────────────────────────────────
            // notifications.view is in every STAFF role's bundle; the one role
            // without it (walkin_customer) is a customer account and has no
            // business on the staff bell.
            Route::middleware('permission:notifications.view,sanctum')->prefix('notifications')->group(function () {
                Route::get('/',             [NotificationController::class, 'index']);
                Route::get('/unread-count', [NotificationController::class, 'unreadCount']);
                Route::post('/read-all',    [NotificationController::class, 'markAllRead']);
                Route::post('/{id}/read',   [NotificationController::class, 'markRead']);
                Route::delete('/{id}',      [NotificationController::class, 'destroy']);
            });

            // ── Comments (Phase 1 - unified thread system) ───────────────────
            Route::prefix('comments')->group(function () {
                Route::get('/',        [CommentController::class, 'index']);
                Route::post('/',       [CommentController::class, 'store']);
                Route::patch('/{id}',  [CommentController::class, 'update']);
                Route::delete('/{id}', [CommentController::class, 'destroy']);
                Route::get('/users',   [CommentController::class, 'users']);
            });

            // ── Channels - DMs and Spaces (Phase 3) ──────────────────────────
            Route::prefix('channels')->group(function () {
                // C2: message by work status — who is clocked in now, who is on today's roster.
                Route::get('/audiences', [ChannelController::class, 'audiences'])->middleware('permission:attendance.view_team,sanctum');
                Route::get('/',                                    [ChannelController::class, 'index']);
                Route::post('/',                                   [ChannelController::class, 'store']);
                Route::post('/dm',                                 [ChannelController::class, 'openDm']);
                Route::post('/context',                            [ChannelController::class, 'findOrCreateContext']);
                Route::get('/attachments/serve',                   [ChannelController::class, 'serveAttachment']);
                Route::post('/attachments',                        [ChannelController::class, 'uploadAttachment']);
                // ── Entity search for # tagging in messages (Phase 6) ────
                Route::get('/entity-search',                       [ChannelController::class, 'entitySearch']);
                // ── Message search across your conversations (chat list search box) ──
                Route::get('/search',                              [ChannelController::class, 'search']);
                // Every space, names and members only — admin and super admin
                // (checked in the controller; anyone else gets a 404).
                Route::get('/spaces/all',                          [ChannelController::class, 'allSpaces']);
                // ── What still needs me: unread, floating notices, waiting on my reply ──
                Route::get('/attention',                           [ChannelController::class, 'attention']);
                // ── Quick replies: the business's saved messages, inserted with `/` ──
                Route::get('/quick-replies',                       [\App\Http\Controllers\Api\QuickReplyController::class, 'index']);
                Route::post('/quick-replies',                      [\App\Http\Controllers\Api\QuickReplyController::class, 'store']);
                Route::patch('/quick-replies/{id}',                [\App\Http\Controllers\Api\QuickReplyController::class, 'update'])->whereNumber('id');
                Route::delete('/quick-replies/{id}',               [\App\Http\Controllers\Api\QuickReplyController::class, 'destroy'])->whereNumber('id');
                Route::get('/{id}',                                [ChannelController::class, 'show']);
                Route::patch('/{id}',                              [ChannelController::class, 'update']);
                Route::delete('/{id}',                             [ChannelController::class, 'destroy']);
                Route::post('/{id}/members',                       [ChannelController::class, 'addMember']);
                Route::delete('/{id}/members/{userId}',            [ChannelController::class, 'removeMember']);
                Route::get('/{id}/messages',                       [ChannelController::class, 'messages']);
                Route::post('/{id}/messages',                      [ChannelController::class, 'sendMessage']);
                Route::patch('/{id}/messages/{msgId}',             [ChannelController::class, 'editMessage']);
                Route::delete('/{id}/messages/{msgId}',            [ChannelController::class, 'deleteMessage']);
                Route::post('/{id}/messages/{msgId}/react',        [ChannelController::class, 'react']);
                Route::post('/{id}/messages/{msgId}/forward',      [ChannelController::class, 'forward']);
                Route::post('/{id}/read',                          [ChannelController::class, 'markRead']);
                Route::post('/{id}/notice-dismiss',                [ChannelController::class, 'dismissNotice']);
                Route::post('/{id}/acknowledge',                   [ChannelController::class, 'acknowledge']);
                // ── Per-user thread dismissal — order/production threads only ───
                Route::post('/{id}/dismiss',                       [ChannelController::class, 'dismiss']);
                Route::post('/{id}/undismiss',                     [ChannelController::class, 'undismiss']);
                // ── Assist rail: summarise · translate · draft · replies (members only) ──
                Route::post('/{id}/assist',                        [\App\Http\Controllers\Api\ChannelAssistController::class, 'run'])->whereNumber('id');
            });

            // ── Global search — powers CommandPalette (⌘K) ─────────────────────
            Route::get('/search', [GlobalSearchController::class, 'search'])
                ->middleware(['throttle:customer-search', 'contacts.mask:orders.view|customers.view']);

            // ── Push subscriptions (PWA Web Push + React Native Expo) ────────
            Route::prefix('push')->group(function () {
                // Web Push (VAPID) — PWA / browser ServiceWorker
                Route::get('/vapid-public-key', [PushController::class, 'vapidPublicKey']);
                Route::post('/subscribe',       [PushController::class, 'subscribe']);
                Route::delete('/unsubscribe',   [PushController::class, 'unsubscribe']);

                // Expo Push Service — React Native mobile app
                Route::post('/subscribe-expo',   [PushController::class, 'subscribeExpo']);
                Route::post('/unsubscribe-expo', [PushController::class, 'unsubscribeExpo']);

                // Native apps (Step 2): APNs / FCM device tokens
                Route::post('/subscribe-device',   [PushController::class, 'subscribeDevice']);
                Route::post('/unsubscribe-device', [PushController::class, 'unsubscribeDevice']);
            });

        });

        // ── Intelligence — proactive signals (Features 1–6, 9, 10) ──────────
        // Each endpoint surfaces module-specific business data (inventory,
        // production, customer, financial), so it's gated by that module's
        // view permission rather than left open to every authenticated staff
        // member like comments/channels/notifications above. Previously this
        // whole block had no permission check at all, so e.g. a tailor or
        // pos_clerk could read customer churn-risk data and budget overruns,
        // and could trigger auto-reorder purchase orders.
        //
        // The Signals report page (role hardening 3A, plan §6: admin and
        // finance) is the only screen that reads reorder-suggestions, the
        // material-shortages list, churn-risk and budget-warnings, so those four also
        // need reports.signals on top of their module's view. The preflight,
        // tailor-workload, geography and channel feeds serve other screens
        // (production order form, production board, Customers & Neema) and
        // keep their module gate alone. The four Signals feeds carry
        // report.business_wide like every other report page (Phase 4A): a
        // report is business-wide for whoever may read it.
        Route::middleware(['auth:sanctum', 'throttle:admin-api', 'ensure.staff'])->prefix('admin/intelligence')->group(function () {
            Route::middleware('permission:inventory.view,sanctum')->group(function () {
                Route::get('/reorder-suggestions',           [IntelligenceController::class, 'reorderSuggestions'])
                    ->middleware(['report.page:signals', 'report.business_wide']);
                Route::get('/material-shortages',            [IntelligenceController::class, 'materialShortages'])
                    ->middleware(['report.page:signals', 'report.business_wide']);
                Route::post('/material-shortages/preflight', [IntelligenceController::class, 'materialShortagesPreflight']);
            });
            Route::post('/auto-reorder/{itemId}', [IntelligenceController::class, 'triggerAutoReorder'])
                ->middleware('permission:procurement.create,sanctum');
            // Every tailor by name, with their load: for the people who assign
            // the work (Tailor View Cycle 2). Under a tailor's own-task scope
            // the figures also read 0 for everyone else.
            Route::get('/tailor-workload', [IntelligenceController::class, 'tailorWorkload'])
                ->middleware('permission:production.manage_assignees,sanctum');
            Route::get('/churn-risk', [IntelligenceController::class, 'churnRisk'])
                ->middleware(['permission:intelligence.view,sanctum', 'report.page:signals', 'report.business_wide']);
            Route::get('/customer-geography', [IntelligenceController::class, 'customerGeography'])
                ->middleware('permission:intelligence.view,sanctum');
            Route::get('/channel-engagement', [IntelligenceController::class, 'channelEngagement'])
                ->middleware('permission:intelligence.view,sanctum');
            Route::get('/budget-warnings', [IntelligenceController::class, 'budgetWarnings'])
                ->middleware(['permission:expenses.view,sanctum', 'report.page:signals', 'report.business_wide']);
            // smart-tasks and entity-previews stay open to all authenticated
            // staff: smart-tasks is a personal to-do aggregation scoped to the
            // current user, and entity-previews only returns data for
            // entities the caller explicitly references (e.g. while @-tagging
            // an order in a channel message) rather than a business-wide list.
            Route::get('/smart-tasks',          [IntelligenceController::class, 'smartTasks']);
            Route::post('/entity-previews',     [IntelligenceController::class, 'entityPreviews']);
        });

        // ═══ PERMISSION-BASED ROUTES (all authenticated staff) ══════════════
        // Every group below is guarded by permission: middleware, not role:.
        // This means any permission can be granted/revoked per user independently
        // of their role — full flexibility without code changes.

        Route::middleware(['auth:sanctum', 'throttle:admin-api', 'ensure.staff'])->prefix('admin')->group(function () {

            // ── Profile — every authenticated staff member ───────────────────
            Route::prefix('profile')->group(function () {
                Route::get('/',                           [ProfileController::class, 'show']);
                Route::put('/',                           [ProfileController::class, 'update']);
                Route::post('/password',                  [ProfileController::class, 'changePassword']);
                Route::post('/avatar',                    [ProfileController::class, 'uploadAvatar']);
                Route::get('/sessions',                   [ProfileController::class, 'sessions']);
                Route::post('/sessions/revoke-all',       [ProfileController::class, 'revokeAllSessions']);
                Route::post('/sessions/{tokenId}/revoke', [ProfileController::class, 'revokeSession']);
                Route::get('/activity',                   [ProfileController::class, 'activity']);
                // Named sign-in devices: the person's own list, names and removals.
                Route::get('/devices',                    [ProfileController::class, 'devices']);
                Route::put('/devices/{deviceId}',         [ProfileController::class, 'renameDevice'])->whereNumber('deviceId');
                Route::delete('/devices/{deviceId}',      [ProfileController::class, 'removeDevice'])->whereNumber('deviceId');
                // The person's own terminal PIN (Phase 4C) — set/change with their password.
                Route::put('/terminal-pin',               [AccountSecurityController::class, 'setTerminalPin']);
                // Passkeys (owner, 2026-10-21): the person's own list; adding and
                // removing one is privileged, so it sits behind step-up.
                Route::get('/passkeys',                   [\App\Http\Controllers\Api\PasskeyController::class, 'index']);
                Route::post('/passkeys/options',          [\App\Http\Controllers\Api\PasskeyController::class, 'registrationOptions'])->middleware('step.up');
                Route::post('/passkeys',                  [\App\Http\Controllers\Api\PasskeyController::class, 'store'])->middleware('step.up');
                Route::delete('/passkeys/{id}',           [\App\Http\Controllers\Api\PasskeyController::class, 'destroy'])->whereNumber('id')->middleware('step.up');
                // The Claude connector (owner only, checked in the controller):
                // making its token is privileged, so it sits behind step-up.
                Route::get('/connector',                  [\App\Http\Controllers\Api\ConnectorController::class, 'show']);
                Route::post('/connector',                 [\App\Http\Controllers\Api\ConnectorController::class, 'store'])->middleware('step.up');
                Route::delete('/connector',               [\App\Http\Controllers\Api\ConnectorController::class, 'destroy']);
            });

            // A clerk's PIN is cleared by their outlet manager (shared outlet),
            // or the owner — decided in the controller, not by users.* (Phase 4C).
            Route::post('/users/{id}/terminal-pin/reset', [UserSecurityController::class, 'resetTerminalPin'])->whereNumber('id');

            // ── Users by role — all staff (assignee dropdowns) ───────────────
            Route::get('/users/role/{role}', [UserController::class, 'byRole']);
            // ── Everyone a production stage can be assigned to — all staff ──
            Route::get('/users/assignable',  [UserController::class, 'assignable']);

            // ── Time Clock — every authenticated staff member ────────────────
            // Geofenced clock in/out + breaks. No permission gate, same as
            // /profile above - this is a basic self-service action.
            Route::prefix('time-clock')->group(function () {
                Route::get('/status',       [TimeClockController::class, 'status']);
                Route::get('/outlets',      [TimeClockController::class, 'availableOutlets']);
                Route::post('/clock-in',    [TimeClockController::class, 'clockIn']);
                Route::post('/clock-out',   [TimeClockController::class, 'clockOut']);
                Route::post('/break/start', [TimeClockController::class, 'startBreak']);
                Route::post('/break/end',   [TimeClockController::class, 'endBreak']);
                Route::get('/my-entries',   [TimeClockController::class, 'myEntries']);
                Route::post('/trail',       [TimeClockController::class, 'trail']);   // location on shift (C1)
            });
            // The clock-in kiosk (C2): the tablet's token has the single ability `kiosk` and reaches only these.
            Route::prefix('kiosk')->group(function () {
                Route::get('/board',     [\App\Http\Controllers\Api\KioskController::class, 'board']);
                Route::post('/punch',    [\App\Http\Controllers\Api\KioskController::class, 'punch']);
                Route::delete('/token',  [\App\Http\Controllers\Api\KioskController::class, 'leave']);
            });
            // Timesheet fix requests (C1) — every staff member
            Route::get('/me/timesheet/fixes',         [\App\Http\Controllers\Api\PeopleRequestsController::class, 'myFixes']);
            Route::post('/me/timesheet/fixes',        [\App\Http\Controllers\Api\PeopleRequestsController::class, 'storeFix']);
            Route::delete('/me/timesheet/fixes/{id}', [\App\Http\Controllers\Api\PeopleRequestsController::class, 'cancelFix'])->whereNumber('id');

            // ── My employee file (People PR 2) — every staff member ─────────
            Route::prefix('me/file')->group(function () {
                Route::get('/',                 [\App\Http\Controllers\Api\PeopleController::class, 'myFile']);
                Route::put('/',                 [\App\Http\Controllers\Api\PeopleController::class, 'updateMyFile']);
                Route::get('/sensitive',        [\App\Http\Controllers\Api\PeopleController::class, 'mySensitive'])->middleware('step.up');
                Route::get('/documents/{doc}',  [\App\Http\Controllers\Api\PeopleController::class, 'myDocumentLink'])->whereNumber('doc');
            });
            // Public holidays: read by everyone (roster, leave); written by hr.edit.
            // ── Checklists and forms (People C4) — every staff member fills; forms.manage runs them ──
            Route::prefix('forms')->group(function () {
                $f = \App\Http\Controllers\Api\FormsController::class;
                Route::get('/today',                          [$f, 'today']);
                Route::get('/mine',                           [$f, 'mine']);
                Route::get('/templates/{id}',                 [$f, 'showTemplate'])->whereNumber('id');
                Route::post('/submissions',                   [$f, 'submit']);
                Route::get('/submissions/{id}',               [$f, 'show'])->whereNumber('id');
                Route::get('/submissions/{id}/file/{key}',    [$f, 'fileLink'])->whereNumber('id')->where('key', '[a-z0-9_]+');
                Route::middleware('permission:forms.manage,sanctum')->group(function () use ($f) {
                    Route::get('/overview',                   [$f, 'overview']);
                    Route::get('/submissions',                [$f, 'index']);
                    Route::get('/templates',                  [$f, 'templates']);
                    Route::post('/templates',                 [$f, 'storeTemplate']);
                    Route::put('/templates/{id}',             [$f, 'updateTemplate'])->whereNumber('id');
                    Route::delete('/templates/{id}',          [$f, 'destroyTemplate'])->whereNumber('id');
                });
            });
            // ── Directory and to-dos (People C5) — every staff member ──
            Route::get('/directory',       [\App\Http\Controllers\Api\DirectoryController::class, 'index']);
            Route::put('/me/directory',    [\App\Http\Controllers\Api\DirectoryController::class, 'updateMine']);
            Route::prefix('todos')->group(function () {
                $td = \App\Http\Controllers\Api\TodosController::class;
                Route::get('/',            [$td, 'index']);
                Route::get('/people',      [$td, 'people']);
                Route::post('/',           [$td, 'store']);
                Route::patch('/{id}',      [$td, 'update'])->whereNumber('id');
                Route::delete('/{id}',     [$td, 'destroy'])->whereNumber('id');
            });
            // ── Signing (People C4 part 2) — the signer's side ──
            Route::prefix('me/sign')->group(function () {
                $sg = \App\Http\Controllers\Api\SigningController::class;
                Route::get('/',              [$sg, 'mine']);
                Route::get('/{id}',          [$sg, 'show'])->whereNumber('id');
                Route::post('/{id}/sign',    [$sg, 'sign'])->whereNumber('id');
                Route::post('/{id}/decline', [$sg, 'decline'])->whereNumber('id');
            });
            // ── Courses (People C4 part 2) — every staff member learns; updates.post writes ──
            Route::prefix('courses')->group(function () {
                $co = \App\Http\Controllers\Api\CoursesController::class;
                Route::get('/',                              [$co, 'index']);
                Route::get('/{id}',                          [$co, 'show'])->whereNumber('id');
                Route::post('/{id}/lessons/{lesson}/done',   [$co, 'lessonDone'])->whereNumber('id')->whereNumber('lesson');
                Route::post('/{id}/quiz',                    [$co, 'quiz'])->whereNumber('id');
                Route::middleware('permission:updates.post,sanctum')->group(function () use ($co) {
                    Route::post('/',                         [$co, 'store']);
                    Route::put('/{id}',                      [$co, 'update'])->whereNumber('id');
                    Route::delete('/{id}',                   [$co, 'destroy'])->whereNumber('id');
                    Route::get('/{id}/progress',             [$co, 'progress'])->whereNumber('id');
                });
            });
            // ── The handbook (People C4) — every staff member reads; updates.post writes ──
            Route::prefix('handbook')->group(function () {
                $h = \App\Http\Controllers\Api\HandbookController::class;
                Route::get('/',         [$h, 'index']);
                Route::get('/{id}',     [$h, 'show'])->whereNumber('id');
                Route::post('/',        [$h, 'store'])->middleware('permission:updates.post,sanctum');
                Route::put('/{id}',     [$h, 'update'])->whereNumber('id')->middleware('permission:updates.post,sanctum');
                Route::delete('/{id}',  [$h, 'destroy'])->whereNumber('id')->middleware('permission:updates.post,sanctum');
            });
            // ── The Updates feed (People C3) — every staff member; updates.post inside the controller ──
            Route::prefix('updates')->group(function () {
                $u = \App\Http\Controllers\Api\UpdatesController::class;
                Route::get('/',                          [$u, 'index']);
                Route::get('/people',                    [$u, 'people']);
                Route::get('/scheduled',                 [$u, 'scheduled'])->middleware('permission:updates.post,sanctum');
                Route::post('/',                         [$u, 'store']);
                Route::get('/{id}',                      [$u, 'show'])->whereNumber('id');
                Route::put('/{id}',                      [$u, 'update'])->whereNumber('id');
                Route::delete('/{id}',                   [$u, 'destroy'])->whereNumber('id');
                Route::post('/{id}/read',                [$u, 'read'])->whereNumber('id');
                Route::post('/{id}/acknowledge',         [$u, 'acknowledge'])->whereNumber('id');
                Route::post('/{id}/comments',            [$u, 'comment'])->whereNumber('id');
                Route::delete('/{id}/comments/{cid}',    [$u, 'removeComment'])->whereNumber('id')->whereNumber('cid');
                Route::post('/{id}/rsvp',                [$u, 'rsvp'])->whereNumber('id');
                Route::get('/{id}/readers',              [$u, 'readersList'])->whereNumber('id');
                Route::get('/{id}/photo',                [$u, 'photoLink'])->whereNumber('id');
            });
            Route::get('/holidays',             [\App\Http\Controllers\Api\PeopleController::class, 'holidays']);
            Route::middleware('permission:hr.edit,sanctum')->group(function () {
                Route::post('/holidays',        [\App\Http\Controllers\Api\PeopleController::class, 'storeHoliday']);
                Route::put('/holidays/{id}',    [\App\Http\Controllers\Api\PeopleController::class, 'updateHoliday'])->whereNumber('id');
                Route::delete('/holidays/{id}', [\App\Http\Controllers\Api\PeopleController::class, 'destroyHoliday'])->whereNumber('id');
            });

            // ── My shifts (People PR 3) — every staff member ────────────────
            Route::prefix('me/shifts')->group(function () {
                $roster = \App\Http\Controllers\Api\RosterController::class;
                Route::get('/',            [$roster, 'mine']);
                Route::post('/{id}/claim', [$roster, 'claim'])->whereNumber('id');
                Route::post('/{id}/swap',  [$roster, 'requestSwap'])->whereNumber('id');
            });
            Route::delete('/me/swaps/{id}', [\App\Http\Controllers\Api\RosterController::class, 'withdrawSwap'])->whereNumber('id');

            // ── My leave (People PR 4) — every staff member ─────────────────
            Route::prefix('me/leave')->group(function () {
                $leave = \App\Http\Controllers\Api\LeaveController::class;
                Route::get('/',           [$leave, 'mine']);
                Route::get('/preview',    [$leave, 'preview']);
                Route::post('/',          [$leave, 'store']);
                Route::delete('/{id}',    [$leave, 'cancelMine'])->whereNumber('id');
            });
            Route::get('/leave/types',    [\App\Http\Controllers\Api\LeaveController::class, 'types']);
            Route::middleware('permission:hr.edit,sanctum')->group(function () {
                Route::put('/leave/types/{id}',  [\App\Http\Controllers\Api\LeaveController::class, 'updateType'])->whereNumber('id');
                Route::post('/leave/adjustments', [\App\Http\Controllers\Api\LeaveController::class, 'adjust']);
            });

            // ── My timesheet (People PR 5) — every staff member ─────────────
            Route::get('/me/timesheet',         [\App\Http\Controllers\Api\TimesheetController::class, 'mine']);
            Route::post('/me/timesheet/submit', [\App\Http\Controllers\Api\TimesheetController::class, 'submit']);

            // ── Timesheets, team side (People PR 5) ─────────────────────────
            // Finance reaches them with timesheets.lock alone, to lock pay periods (owner, 2026-11-04).
            Route::middleware('permission:attendance.view_team|timesheets.lock,sanctum')->group(function () {
                $ts = \App\Http\Controllers\Api\TimesheetController::class;
                Route::get('/timesheets',                        [$ts, 'index']);
                Route::get('/timesheets/export',                 [$ts, 'export'])->middleware(['permission:timesheets.lock,sanctum', 'step.up']);
                Route::get('/timesheets/person/{user}',          [$ts, 'show'])->whereNumber('user');
                Route::post('/timesheets/person/{user}/approve', [$ts, 'approve'])->whereNumber('user')->middleware('permission:attendance.manage,sanctum');
                Route::post('/timesheets/person/{user}/send-back', [$ts, 'sendBack'])->whereNumber('user')->middleware('permission:attendance.manage,sanctum');
                Route::post('/pay-periods/{id}/lock',            [$ts, 'lock'])->whereNumber('id')->middleware('permission:timesheets.lock,sanctum');
                Route::post('/pay-periods/{id}/unlock',          [$ts, 'unlock'])->whereNumber('id')->middleware('step.up');
                Route::get('/pay-groups',                        [$ts, 'groups']);
                Route::post('/pay-groups',                       [$ts, 'storeGroup'])->middleware('permission:hr.edit,sanctum');
                Route::put('/pay-groups/{id}',                   [$ts, 'updateGroup'])->whereNumber('id')->middleware('permission:hr.edit,sanctum');
            });

            // ── Payroll (People PR 6): payroll.view reads; payroll.run drafts, approves and pays (step-up) ──
            Route::get('/me/payslips',             [\App\Http\Controllers\Api\PayrollController::class, 'myPayslips']);
            Route::get('/me/payslips/{line}/pdf',  [\App\Http\Controllers\Api\PayrollController::class, 'myPayslipPdf'])->whereNumber('line')->middleware('step.up');
            Route::get('/me/advances',             [\App\Http\Controllers\Api\AdvancesController::class, 'mine']);
            Route::post('/me/advances',            [\App\Http\Controllers\Api\AdvancesController::class, 'store']);
            Route::delete('/me/advances/{id}',     [\App\Http\Controllers\Api\AdvancesController::class, 'cancelMine'])->whereNumber('id');
            Route::middleware('permission:payroll.view,sanctum')->prefix('payroll')->group(function () {
                $pay = \App\Http\Controllers\Api\PayrollController::class;
                Route::get('/runs',                              [$pay, 'index']);
                Route::post('/runs',                             [$pay, 'store'])->middleware('permission:payroll.run,sanctum');
                Route::get('/runs/{id}',                         [$pay, 'show'])->whereNumber('id');
                Route::post('/runs/{id}/recalculate',            [$pay, 'recalculate'])->whereNumber('id')->middleware('permission:payroll.run,sanctum');
                Route::delete('/runs/{id}',                      [$pay, 'destroy'])->whereNumber('id')->middleware('permission:payroll.run,sanctum');
                Route::post('/runs/{id}/approve',                [$pay, 'approve'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::post('/runs/{id}/pay',                    [$pay, 'pay'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::get('/runs/{id}/lines/{line}/payslip',    [$pay, 'payslip'])->whereNumber('id')->whereNumber('line')->middleware('step.up');
                Route::get('/runs/{id}/payout',                  [$pay, 'payoutFile'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::get('/runs/{id}/payout-readiness',        [$pay, 'payoutReadiness'])->whereNumber('id');
                Route::get('/returns',                           [$pay, 'returns'])->middleware(['permission:payroll.run,sanctum', 'step.up']);
                // People & pay: salary, government deductions and last payment per person
                Route::get('/people',                            [$pay, 'people']);
                Route::post('/people/{user}/deductions',         [$pay, 'setDeductions'])->whereNumber('user')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                // Commission on top of salary: finance records, a super admin approves, the pay run pays
                $com = \App\Http\Controllers\Api\CommissionsController::class;
                Route::get('/commissions',                       [$com, 'index']);
                Route::post('/commissions',                      [$com, 'store'])->middleware('permission:payroll.run,sanctum');
                Route::post('/commissions/paye',                 [$com, 'setPaye'])->middleware('step.up');
                Route::post('/commissions/{id}/approve',         [$com, 'approve'])->whereNumber('id')->middleware('step.up');
                Route::post('/commissions/{id}/void',            [$com, 'void'])->whereNumber('id')->middleware('permission:payroll.run,sanctum');
                // Advances and loans (People PR 7)
                $adv = \App\Http\Controllers\Api\AdvancesController::class;
                Route::get('/advances',                          [$adv, 'index']);
                Route::post('/advances',                         [$adv, 'storeForPerson'])->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::post('/advances/{id}/approve',            [$adv, 'approve'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::post('/advances/{id}/decline',            [$adv, 'decline'])->whereNumber('id')->middleware('permission:payroll.run,sanctum');
                Route::post('/advances/{id}/payout',             [$adv, 'payout'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::post('/advances/{id}/repay',              [$adv, 'repay'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::get('/rates',                             [$pay, 'rates']);
                Route::post('/rates',                            [$pay, 'storeRate'])->middleware(['permission:payroll.run,sanctum', 'step.up']);
                Route::post('/rates/{id}/confirm',               [$pay, 'confirmRate'])->whereNumber('id')->middleware(['permission:payroll.run,sanctum', 'step.up']);
            });

            // ── Leave, team side (People PR 4): read with attendance.view_team; decisions are checked per person ──
            Route::middleware('permission:attendance.view_team,sanctum')->prefix('leave')->group(function () {
                $leave = \App\Http\Controllers\Api\LeaveController::class;
                Route::get('/requests',                 [$leave, 'requests']);
                Route::get('/calendar',                 [$leave, 'calendar']);
                Route::post('/requests',                [$leave, 'storeForPerson']);
                Route::post('/requests/{id}/approve',   [$leave, 'approve'])->whereNumber('id');
                Route::post('/requests/{id}/decline',   [$leave, 'decline'])->whereNumber('id');
                Route::delete('/requests/{id}',         [$leave, 'cancel'])->whereNumber('id');
            });

            // ── Roster (People PR 3): read with attendance.view_team, write with roster.manage ──
            Route::middleware('permission:attendance.view_team,sanctum')->prefix('roster')->group(function () {
                $roster = \App\Http\Controllers\Api\RosterController::class;
                Route::get('/',                         [$roster, 'week']);
                Route::get('/swaps',                    [$roster, 'swaps']);
                Route::get('/templates',                [$roster, 'templates']);      // C4
                Route::middleware('permission:roster.manage,sanctum')->group(function () use ($roster) {
                    Route::post('/templates',           [$roster, 'storeTemplate']);  // C4
                    Route::delete('/templates/{id}',    [$roster, 'destroyTemplate'])->whereNumber('id');
                    Route::post('/shifts',              [$roster, 'store']);
                    Route::put('/shifts/{id}',          [$roster, 'update'])->whereNumber('id');
                    Route::delete('/shifts/{id}',       [$roster, 'destroy'])->whereNumber('id');
                    Route::post('/publish',             [$roster, 'publish']);
                    Route::post('/copy-week',           [$roster, 'copyWeek']);
                    Route::post('/swaps/{id}/approve',  [$roster, 'approveSwap'])->whereNumber('id');
                    Route::post('/swaps/{id}/decline',  [$roster, 'declineSwap'])->whereNumber('id');
                });
            });

            // ── People: employee files and documents (People PR 2) ──────────
            Route::middleware('permission:hr.view,sanctum')->prefix('people')->group(function () {
                $people = \App\Http\Controllers\Api\PeopleController::class;
                Route::get('/',                                 [$people, 'index']);
                Route::get('/documents/expiring',               [$people, 'expiring']);
                Route::get('/{user}',                           [$people, 'show'])->whereNumber('user');
                Route::get('/{user}/leave',                     [\App\Http\Controllers\Api\LeaveController::class, 'forPerson'])->whereNumber('user');
                Route::put('/{user}',                           [$people, 'update'])->whereNumber('user')->middleware('permission:hr.edit,sanctum');
                Route::get('/{user}/sensitive',                 [$people, 'sensitive'])->whereNumber('user')->middleware(['permission:hr.view_sensitive,sanctum', 'step.up']);
                Route::put('/{user}/sensitive',                 [$people, 'updateSensitive'])->whereNumber('user')->middleware(['permission:hr.edit,sanctum', 'permission:hr.view_sensitive,sanctum', 'step.up']);
                Route::get('/{user}/pay',                       [\App\Http\Controllers\Api\PayrollController::class, 'structures'])->whereNumber('user')->middleware(['permission:hr.view_sensitive,sanctum', 'step.up']);
                Route::post('/{user}/pay',                      [\App\Http\Controllers\Api\PayrollController::class, 'storeStructure'])->whereNumber('user')->middleware(['permission:hr.edit,sanctum', 'permission:hr.view_sensitive,sanctum', 'step.up']);
                Route::post('/{user}/documents',                [$people, 'storeDocument'])->whereNumber('user')->middleware('permission:hr.edit,sanctum');
                Route::get('/{user}/documents/{doc}',           [$people, 'documentLink'])->whereNumber('user')->whereNumber('doc');
                Route::delete('/{user}/documents/{doc}',        [$people, 'removeDocument'])->whereNumber('user')->whereNumber('doc')->middleware('permission:hr.edit,sanctum');
                // Signing requests (C4 part 2): HR asks, cancels; the list is for hr.view.
                Route::get('/{user}/signing',                   [\App\Http\Controllers\Api\SigningController::class, 'index'])->whereNumber('user');
                Route::post('/{user}/signing',                  [\App\Http\Controllers\Api\SigningController::class, 'store'])->whereNumber('user')->middleware('permission:hr.edit,sanctum');
                Route::delete('/{user}/signing/{id}',           [\App\Http\Controllers\Api\SigningController::class, 'cancel'])->whereNumber('user')->whereNumber('id')->middleware('permission:hr.edit,sanctum');
            });

            // ── Activity logs: the audit trail — super_admin only ────────────
            // Was permission:users.view, so anyone who could list staff could
            // read (and export) everything everyone did. The trail now holds
            // every change and every staff API call; it is the owner's.
            // /clear no longer deletes: the trail is append-only (2026_09_21
            // migration) and the endpoint answers 403 and records the attempt.
            Route::middleware('role:super_admin')->prefix('activity-logs')->group(function () {
                Route::get('/',                   [AuditLogController::class, 'index']);
                Route::get('/requests',           [AuditLogController::class, 'requests']);
                Route::get('/integrity',          [AuditLogController::class, 'integrity']);
                Route::get('/record/{type}/{id}', [AuditLogController::class, 'record'])->whereNumber('id');
                Route::get('/export',             [AuditLogController::class, 'export'])->middleware('step.up');
                Route::post('/clear',             [AuditLogController::class, 'clear']);
                Route::get('/{id}',               [AuditLogController::class, 'show'])->whereNumber('id');
            });

            // ── Downloads: approval, my requests, the owner's ledger ─────────
            // Every file a staff member takes passes App\Http\Middleware\DownloadGate.
            // Who may decide is enforced in the controller (owner + the managers
            // he delegates to — not a permission, which super_admin would bypass).
            Route::prefix('downloads')->group(function () {
                Route::get('/capabilities',             [DownloadRequestController::class, 'capabilities']);
                Route::get('/mine',                     [DownloadRequestController::class, 'mine']);
                Route::post('/requests',                [DownloadRequestController::class, 'store']);
                Route::get('/requests',                 [DownloadRequestController::class, 'index']);
                Route::post('/requests/{uuid}/cancel',  [DownloadRequestController::class, 'cancel'])->whereUuid('uuid');
                Route::post('/requests/{uuid}/token',   [DownloadRequestController::class, 'token'])->whereUuid('uuid');
                Route::post('/requests/{uuid}/approve', [DownloadRequestController::class, 'approve'])->whereUuid('uuid')->middleware('step.up');
                Route::post('/requests/{uuid}/deny',    [DownloadRequestController::class, 'deny'])->whereUuid('uuid');
                Route::get('/all',                      [DownloadRequestController::class, 'all']);
                Route::get('/approvers',                [DownloadRequestController::class, 'approvers']);
                Route::post('/approvers',               [DownloadRequestController::class, 'addApprover'])->middleware('step.up');
                Route::delete('/approvers/{userId}',    [DownloadRequestController::class, 'removeApprover'])->whereNumber('userId')->middleware('step.up');
                Route::get('/{uuid}/archive',           [DownloadRequestController::class, 'archive'])->whereUuid('uuid');
            });

            // ── Approvals inbox (Phase 3B engine) ────────────────────────────
            // One queue for every approval: what the caller can sign now, and
            // what they submitted. Who may sign each band is the engine's
            // decision (band key, maker ≠ checker, one signature per person) —
            // not route middleware, which super_admin's Gate::before would pass.
            // Thresholds: readable by staff, changed by the super admin alone
            // (checked in the controller, on the role).
            Route::prefix('approvals')->group(function () {
                Route::get('/inbox',                [\App\Http\Controllers\Api\ApprovalController::class, 'inbox']);
                Route::get('/mine',                 [\App\Http\Controllers\Api\ApprovalController::class, 'mine']);
                Route::get('/thresholds',           [\App\Http\Controllers\Api\ApprovalController::class, 'thresholds']);
                Route::put('/thresholds/{event}',   [\App\Http\Controllers\Api\ApprovalController::class, 'updateThresholds'])
                    ->where('event', '[a-z_]+');
                Route::get('/{id}',                 [\App\Http\Controllers\Api\ApprovalController::class, 'show'])->whereNumber('id');
                Route::post('/{id}/sign',           [\App\Http\Controllers\Api\ApprovalController::class, 'sign'])->whereNumber('id');
                Route::post('/{id}/reject',         [\App\Http\Controllers\Api\ApprovalController::class, 'reject'])->whereNumber('id');
                Route::post('/{id}/resubmit',       [\App\Http\Controllers\Api\ApprovalController::class, 'resubmit'])->whereNumber('id');
            });

            // ── Proposals (Phase 3C) ─────────────────────────────────────────
            // Changes to money-relevant values (prices, costs, tax, FX,
            // settlement, credit) that apply only once signed. Who may propose
            // each is the event's maker keys, checked in ProposalService; the
            // signing is the Approvals inbox above.
            Route::prefix('proposals')->group(function () {
                Route::get('/',                   [\App\Http\Controllers\Api\ProposalController::class, 'index']);
                Route::post('/',                  [\App\Http\Controllers\Api\ProposalController::class, 'store']);
                Route::post('/preview',           [\App\Http\Controllers\Api\ProposalController::class, 'preview']);
                Route::get('/thresholds',         [\App\Http\Controllers\Api\ProposalController::class, 'thresholds']);
                Route::put('/thresholds/{event}', [\App\Http\Controllers\Api\ProposalController::class, 'updateThresholds'])
                    ->where('event', '[a-z_]+');
                Route::get('/{id}',               [\App\Http\Controllers\Api\ProposalController::class, 'show'])->whereNumber('id');
                Route::post('/{id}/withdraw',     [\App\Http\Controllers\Api\ProposalController::class, 'withdraw'])->whereNumber('id');
            });

            // ── Trash / Recycle Bin (super_admin only) ────────────────────────
            // BUGFIX: this group previously had no role/permission middleware
            // at all - only auth:sanctum from the outer wrapper - despite the
            // comment above claiming "super_admin only". Any authenticated
            // staff member (pos_clerk, tailor, etc.) could restore or
            // permanently force-delete soft-deleted records across every
            // model in the system. Added the role check that was always
            // intended here.
            // settings.manage ("Manage Recycle Bin") is the advertised control.
            // Nobody but the super_admin wildcard holds it today, so behaviour
            // is identical — but the toggle on the Roles screen now actually
            // governs this, instead of a role name buried in a route file.
            Route::middleware(['permission:settings.manage,sanctum'])->prefix('trash')->group(function () {
                Route::get('/',                          [TrashController::class, 'summary']);
                Route::get('/{model}',                   [TrashController::class, 'index']);
                Route::post('/{model}/restore-all',      [TrashController::class, 'restoreAll']);
                Route::delete('/{model}/empty',          [TrashController::class, 'emptyModel']);
                Route::post('/{model}/{id}/restore',     [TrashController::class, 'restore']);
                Route::delete('/{model}/{id}',           [TrashController::class, 'forceDelete']);
            });

            // ── Products ─────────────────────────────────────────────────────
            // Writes to ONE product also pass 'product.editable' (App\Support\ProductEditGate,
            // owner 2026-12-02): without products.edit_any, only the products a person
            // added; without products.publish, only while they are drafts. Publishing
            // and archiving are products.publish. Categories and reviews are catalogue-
            // wide, so their writes are products.edit_any.
            Route::middleware('permission:products.view,sanctum')->prefix('products')->group(function () {
                Route::get('/',                               [ProductController::class, 'adminIndex']);
                Route::get('/export-template',                [ProductController::class, 'exportTemplate']);
                // The currencies a product is priced in, for the product form.
                // The form used to read the Setup list (settings.view), so someone
                // who may add products but not open Setup saw no price boxes at
                // all (owner, 2026-12-08). Before /{id}, or "price-currencies"
                // would be read as a product id.
                Route::get('/price-currencies',               [ProductController::class, 'priceCurrencies'])
                    ->middleware('permission:products.create|products.edit,sanctum');
                Route::get('/{id}',                           [ProductController::class, 'adminShow']);
                Route::get('/{productId}/tax-rates',          [TaxRateController::class, 'productRates']);
                Route::prefix('/{productId}/bom')->group(function () {
                    // Cost-bearing reads (material unit costs, total BOM cost)
                    // need their own gate: products.view reaches every till
                    // clerk via the raise_order dependency, and a clerk has no
                    // business seeing what a cassock costs to make.
                    Route::get('/',                    [BomController::class, 'index'])
                        ->middleware('permission:production.view_bom,sanctum');
                    Route::get('/{bomId}',             [BomController::class, 'show'])
                        ->middleware('permission:production.view_bom,sanctum');
                    // Feasibility is "can we make N of this" — shortages, not
                    // costs — and the raise-order flow needs it, so it stays on
                    // products.view.
                    Route::get('/{bomId}/feasibility', [BomController::class, 'feasibility']);
                });

                // Write actions require create/edit/delete permissions
                Route::post('/',                              [ProductController::class, 'store'])
                    ->middleware('permission:products.create,sanctum');
                Route::post('/bulk-import',                   [ProductController::class, 'bulkImport'])
                    ->middleware('permission:products.import,sanctum');
                Route::put('/{id}',                           [ProductController::class, 'update'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::put('/{id}/measurement-profiles/{profile}', [ProductController::class, 'updateMeasurementProfile'])
                    ->whereIn('profile', ['men', 'ladies'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::delete('/{id}',                        [ProductController::class, 'destroy'])
                    ->middleware('permission:products.delete,sanctum');
                Route::put('/{id}/publish',                   [ProductController::class, 'publish'])
                    ->middleware('permission:products.publish,sanctum');
                Route::put('/{id}/archive',                   [ProductController::class, 'archive'])
                    ->middleware('permission:products.publish,sanctum');
                Route::post('/{id}/images',                   [ProductController::class, 'uploadImages'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::put('/{id}/images/reorder',            [ProductController::class, 'reorderImages'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::put('/{id}/images/{imageId}/primary',  [ProductController::class, 'setPrimaryImage'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::delete('/{id}/images/{imageId}',       [ProductController::class, 'deleteImage'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::post('/{id}/video',                    [ProductController::class, 'uploadVideo'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                // Polled while a conversion runs — a read, so it takes the
                // view permission rather than edit.
                Route::get('/{id}/video',                     [ProductController::class, 'videoStatus'])
                    ->middleware('permission:products.view,sanctum');
                Route::delete('/{id}/video',                  [ProductController::class, 'deleteVideo'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::post('/{id}/variants',                 [ProductController::class, 'addVariant'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::put('/{productId}/variants/{variantId}',    [ProductController::class, 'updateVariant'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::delete('/{productId}/variants/{variantId}', [ProductController::class, 'deleteVariant'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                Route::post('/{productId}/tax-rates',         [TaxRateController::class, 'syncProductRates'])
                    ->middleware(['permission:products.edit,sanctum', 'product.editable']);
                // BOM writes have their own key (Phase 2): what a garment is
                // made of — and so what it costs — is procurement's to decide,
                // not whoever may edit the catalogue.
                Route::prefix('/{productId}/bom')->group(function () {
                    Route::post('/',                   [BomController::class, 'store'])
                        ->middleware('permission:bom.edit,sanctum');
                    Route::put('/{bomId}',             [BomController::class, 'update'])
                        ->middleware('permission:bom.edit,sanctum');
                    Route::delete('/{bomId}',          [BomController::class, 'destroy'])
                        ->middleware('permission:bom.edit,sanctum');
                    Route::put('/{bomId}/activate',    [BomController::class, 'activate'])
                        ->middleware('permission:bom.edit,sanctum');
                });
            });

            // ── Categories ───────────────────────────────────────────────────
            Route::middleware('permission:products.view,sanctum')->prefix('categories')->group(function () {
                Route::get('/',        [CategoryController::class, 'adminIndex']);
                Route::get('/{id}',    [CategoryController::class, 'adminShow']);

                Route::post('/',                   [CategoryController::class, 'store'])
                    ->middleware('permission:products.edit_any,sanctum');
                Route::put('/reorder',             [CategoryController::class, 'reorder'])
                    ->middleware('permission:products.edit_any,sanctum');
                Route::put('/{id}',                [CategoryController::class, 'update'])
                    ->middleware('permission:products.edit_any,sanctum');
                Route::delete('/{id}',             [CategoryController::class, 'destroy'])
                    ->middleware('permission:products.delete,sanctum');
                Route::put('/{id}/toggle',         [CategoryController::class, 'toggleStatus'])
                    ->middleware('permission:products.edit_any,sanctum');
                Route::post('/{id}/image',         [CategoryController::class, 'uploadImage'])
                    ->middleware('permission:products.edit_any,sanctum');
                Route::delete('/{id}/image',       [CategoryController::class, 'deleteImage'])
                    ->middleware('permission:products.edit_any,sanctum');
            });

            // ── Marketing: liturgical seasons + Blessed Friday campaigns ──────
            // NOT products.view. That is a read permission on the catalogue,
            // and it was opening Seasons, Campaigns and — because the home-front
            // pages are built on marketing banners — editing the public
            // storefront. A cashier held it via the orders.create dependency.
            Route::middleware('permission:marketing.view,sanctum')->prefix('marketing')->group(function () {
                Route::get('/seasons',          [\App\Http\Controllers\Api\SeasonController::class, 'adminIndex']);
                Route::get('/seasons/{id}',     [\App\Http\Controllers\Api\SeasonController::class, 'adminShow']);
                Route::post('/seasons',         [\App\Http\Controllers\Api\SeasonController::class, 'store'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::put('/seasons/{id}',     [\App\Http\Controllers\Api\SeasonController::class, 'update'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::delete('/seasons/{id}',  [\App\Http\Controllers\Api\SeasonController::class, 'destroy'])
                    ->middleware('permission:marketing.manage,sanctum');

                Route::get('/promotions',         [\App\Http\Controllers\Api\PromotionController::class, 'adminIndex']);
                Route::get('/promotions/{id}',    [\App\Http\Controllers\Api\PromotionController::class, 'adminShow']);
                Route::post('/promotions',        [\App\Http\Controllers\Api\PromotionController::class, 'store'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::put('/promotions/{id}',    [\App\Http\Controllers\Api\PromotionController::class, 'update'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::delete('/promotions/{id}', [\App\Http\Controllers\Api\PromotionController::class, 'destroy'])
                    ->middleware('permission:marketing.manage,sanctum');

                // Marketing content blocks (homepage hero slider, promos, etc.)
                Route::get('/banners',             [\App\Http\Controllers\Api\BannerController::class, 'adminIndex']);
                Route::get('/banners/{id}',        [\App\Http\Controllers\Api\BannerController::class, 'adminShow']);
                Route::post('/banners',            [\App\Http\Controllers\Api\BannerController::class, 'store'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::post('/banners/{id}/image', [\App\Http\Controllers\Api\BannerController::class, 'uploadImage'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::put('/banners/{id}',        [\App\Http\Controllers\Api\BannerController::class, 'update'])
                    ->middleware('permission:marketing.manage,sanctum');
                Route::delete('/banners/{id}',     [\App\Http\Controllers\Api\BannerController::class, 'destroy'])
                    ->middleware('permission:marketing.manage,sanctum');
            });

            // ── Insights / analytics ──────────────────────────────────────────
            // Storefront Insights: visitors and online buyers by country — the
            // storefront's half of the customer picture, so it follows the
            // Customers & Neema report (was reports.view; role hardening 3A).
            Route::middleware(['report.page:customers', 'report.business_wide'])->prefix('analytics')->group(function () {
                Route::get('/overview', [\App\Http\Controllers\Api\AnalyticsController::class, 'overview']);
            });

            // ── Reviews ──────────────────────────────────────────────────────
            Route::middleware('permission:products.edit_any,sanctum')->prefix('reviews')->group(function () {
                Route::get('/',              [ProductReviewController::class, 'adminIndex']);
                Route::put('/{id}/approve',  [ProductReviewController::class, 'approve']);
                Route::put('/{id}/reject',   [ProductReviewController::class, 'reject']);
                Route::delete('/{id}/force', [ProductReviewController::class, 'forceDelete']);
            });

            // ── Orders ───────────────────────────────────────────────────────
            // What whoever holds this phone number has ordered — read-only, one
            // call for the chat agent (2026-11-24). Registered BEFORE the orders
            // group so "by-phone" is never read as an order {id}. Order history
            // is the customer's financial profile: customers.insights, whose
            // data scope bounds it (CustomerOrderHistory) — not orders.view.
            // Whole numbers only, so it is not a way to walk the phone book.
            Route::post('/orders/receipt-lookup', \App\Http\Controllers\Api\ReceiptLookupController::class)
                ->middleware(['permission:orders.receipt_lookup,sanctum', 'permission:orders.view,sanctum', 'permission:customers.insights,sanctum', 'permission:payments.view,sanctum']);

            Route::get('/orders/by-phone', [CustomerController::class, 'ordersByPhone'])
                ->middleware(['permission:customers.insights,sanctum', 'contacts.mask:customers.view']);

            Route::middleware(['permission:orders.view,sanctum', 'contacts.mask:orders.view'])->prefix('orders')->group(function () {
                Route::get('/',                          [OrderController::class, 'index']);
                // Must come before GET /{id} - otherwise Laravel matches
                // "export" as the {id} parameter and routes to show() instead.
                Route::get('/export',                    [OrderController::class, 'exportCsv'])->middleware('step.up');
                // Also before /{id} for the same reason as /export.
                Route::get('/pending-queue',             [OrderController::class, 'pendingQueue']);
                // The shipping-fee modal's method picker: active methods only,
                // read-only. Gated by the action it serves, not settings.view —
                // the Setup endpoint it used to call is what dragged Setup into
                // every outlet manager's login. Same data as the POS picker.
                Route::get('/shipping-methods',          [PosController::class, 'shippingMethods'])
                    ->middleware('permission:orders.set_shipping_fee,sanctum');
                Route::get('/{id}',                      [OrderController::class, 'show']);
                Route::get('/{id}/audit-log',            [OrderController::class, 'auditLog']);
                Route::get('/{id}/workspace', [\App\Http\Controllers\Api\OrderWorkspaceController::class, 'show'])->whereNumber('id');
                Route::patch('/{id}/customer-details', [\App\Http\Controllers\Api\OrderWorkspaceController::class, 'correctBilling'])
                    ->whereNumber('id')->middleware(['permission:orders.edit,sanctum', 'step.up']);
                Route::get('/{id}/invoice',              [OrderController::class, 'generateInvoice']);
                Route::get('/{id}/payment-link',         [OrderController::class, 'paymentLink']);

                Route::put('/{id}/status',               [OrderController::class, 'updateStatus'])
                    ->middleware('permission:orders.edit,sanctum');
                Route::post('/{id}/notes',               [OrderController::class, 'addNote'])
                    ->middleware('permission:orders.edit,sanctum');
                Route::post('/{id}/attach-customer',     [OrderController::class, 'attachCustomer'])
                    ->middleware('permission:orders.edit|orders.create,sanctum');
                Route::post('/{id}/void',                [OrderController::class, 'voidOrder'])
                    ->middleware('permission:orders.cancel,sanctum');
                Route::post('/{id}/refund',              [OrderController::class, 'refund'])
                    ->middleware('permission:orders.refund,sanctum');
                Route::post('/{id}/payments',            [OrderController::class, 'addPayment'])
                    ->middleware('permission:payments.record,sanctum');
                // A payment recorded by mistake, undone: the super admin at once,
                // everyone else as a payment_void request finance signs.
                Route::post('/{id}/payments/reverse',               [OrderController::class, 'reversePayment'])
                    ->middleware('permission:payments.void|payments.request_void,sanctum');
                Route::post('/{id}/payments/{paymentId}/reverse',   [OrderController::class, 'reversePayment'])
                    ->middleware('permission:payments.void|payments.request_void,sanctum');
                Route::post('/{id}/payments/{paymentId}/verify-mpesa',    [PaymentController::class, 'verifyMpesa'])
                    ->middleware('permission:payments.record,sanctum');
                Route::post('/{id}/payments/{paymentId}/verify-paystack', [PaymentController::class, 'verifyPaystack'])
                    ->middleware('permission:payments.record,sanctum');
                Route::post('/{id}/resend-confirmation', [OrderController::class, 'resendConfirmation'])
                    ->middleware('permission:orders.edit,sanctum');
                Route::patch('/{id}/shipping-fee',       [OrderController::class, 'setShippingFee'])
                    ->middleware('permission:orders.set_shipping_fee,sanctum');
                Route::patch('/{id}/items/{itemId}/price', [OrderController::class, 'adjustItemPrice'])
                    ->middleware('permission:orders.edit,sanctum');
                // Add / edit / remove lines on an existing order. Its own
                // permission, NOT orders.edit: orders.edit is a day-to-day
                // outlet-manager permission for status and notes, while this
                // moves the money on a receipt that may already be paid — the
                // same reasoning that fenced orders.reduce_shipping_fee off.
                Route::put('/{id}/items',                [OrderController::class, 'updateItems'])
                    ->middleware('permission:orders.edit_items,sanctum');
                Route::post('/{id}/items/{itemId}/production', [OrderController::class, 'raiseItemProduction'])
                    ->middleware('permission:production.raise_order,sanctum');
                Route::get('/{id}/items/{itemId}/production-materials', [OrderController::class, 'productionMaterials'])
                    ->whereNumber('id')->whereNumber('itemId')
                    ->middleware('permission:production.raise_order,sanctum');
                Route::post('/{id}/set-deposit',         [OrderController::class, 'setDeposit'])
                    ->middleware('permission:orders.set_deposit,sanctum');
                Route::post('/{id}/update-currency',     [OrderController::class, 'updateCurrency'])
                    ->middleware('permission:orders.edit,sanctum');
                // "Bill in" USD or the customer's own currency (owner, 2026-11-05);
                // after payment the controller requires the super admin and step-up.
                Route::post('/{id}/bill-currency',       [OrderController::class, 'billCurrency'])
                    ->middleware('permission:orders.edit,sanctum');
                // Revisions of the order's issued documents (2026-10-16): the
                // invoice copy's history; the owner's payment-detail correction
                // (super admin only, checked in the controller).
                Route::get('/{id}/document-revisions', [\App\Http\Controllers\Api\SalesDocumentRevisionController::class, 'index'])->whereNumber('id');
                Route::put('/{id}/payments/{paymentId}/revise', [\App\Http\Controllers\Api\SalesDocumentRevisionController::class, 'revisePayment'])
                    ->whereNumber('id')->whereNumber('paymentId');
                // The owner deletes a payment, softly (voided and hidden; the record stays).
                Route::post('/{id}/payments/{paymentId}/remove', [\App\Http\Controllers\Api\SalesDocumentRevisionController::class, 'removePayment'])
                    ->whereNumber('id')->whereNumber('paymentId');
                Route::post('/{id}/shipments',           [ShipmentController::class, 'create'])
                    ->middleware('permission:shipment.create,sanctum');
                Route::post('/{id}/payment',             [PaymentController::class, 'initiatePayment'])
                    ->middleware('permission:payments.record,sanctum');
            });

            // ── Shipments ────────────────────────────────────────────────────
            Route::middleware(['permission:shipment.view,sanctum', 'contacts.mask:shipment.view'])->prefix('shipments')->group(function () {
                Route::get('/',           [ShipmentController::class, 'index']);
                Route::get('/{id}',       [ShipmentController::class, 'show']);
                Route::get('/{id}/tracking',  [ShipmentController::class, 'getTracking']);
                Route::get('/{id}/audit-log', [ShipmentController::class, 'auditLog']);
                Route::get('/{id}/attachments/{attachmentId}',                       [ShipmentController::class, 'serveShipmentAttachment']);
                Route::get('/{id}/tracking/{trackingId}/attachments/{attachmentId}', [ShipmentController::class, 'serveTrackingAttachment']);

                // Editing shipment details is now gated by its own permission,
                // separate from adding tracking events.
                Route::put('/{id}',                  [ShipmentController::class, 'update'])
                    ->middleware('permission:shipment.edit,sanctum');
                Route::post('/{id}/tracking',        [ShipmentController::class, 'addTracking'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');
                Route::post('/{id}/mark-delivered',  [ShipmentController::class, 'markDelivered'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');
                Route::post('/{id}/cancel',          [ShipmentController::class, 'cancel'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');
                Route::post('/{id}/upload-attachment',               [ShipmentController::class, 'uploadShipmentAttachment'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');
                Route::post('/{id}/tracking/{trackingId}/upload-attachment', [ShipmentController::class, 'uploadTrackingAttachment'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');

                // Every ShipmentAttachment row carries shipment_id regardless of
                // whether it's attached to the shipment itself or one of its
                // tracking events (attachable_type/attachable_id), so delete and
                // visibility-toggle only ever need the flat {id}/attachments/{attachmentId}
                // shape - there's no separate tracking-nested variant of these two.
                Route::delete('/{id}/attachments/{attachmentId}', [ShipmentController::class, 'deleteAttachment'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');
                Route::patch('/{id}/attachments/{attachmentId}',  [ShipmentController::class, 'updateAttachmentVisibility'])
                    ->middleware('permission:shipment.manage_tracking,sanctum');
            });

            // ── Returns ──────────────────────────────────────────────────────
            Route::middleware(['permission:orders.manage_returns,sanctum', 'contacts.mask:orders.manage_returns'])->prefix('returns')->group(function () {
                Route::get('/',                     [ReturnController::class, 'index']);
                Route::get('/{id}',                 [ReturnController::class, 'show']);
                Route::put('/{id}/status',          [ReturnController::class, 'updateStatus']);
                Route::post('/{id}/approve',        [ReturnController::class, 'approve']);
                Route::post('/{id}/reject',         [ReturnController::class, 'reject']);
                Route::post('/{id}/process-refund', [ReturnController::class, 'processRefund']);
            });

            Route::middleware(['permission:quotations.view,sanctum'])->prefix('neema/quotations')->group(function () {
                Route::put('/{key}', [\App\Http\Controllers\Api\NeemaQuotationController::class, 'write'])
                    ->whereUuid('key')->middleware('permission:quotations.neema_manage,sanctum');
                Route::post('/{key}/state', [\App\Http\Controllers\Api\NeemaQuotationController::class, 'state'])
                    ->whereUuid('key')->middleware('permission:quotations.neema_manage,sanctum');
                Route::post('/{key}/accept', [\App\Http\Controllers\Api\NeemaQuotationController::class, 'accept'])
                    ->whereUuid('key')->middleware('permission:quotations.neema_accept,sanctum');
            });

            // ── Quotations ───────────────────────────────────────────────────
            // Front of the quotation → invoice → receipt flow.
            Route::middleware(['permission:quotations.view,sanctum', 'contacts.mask:quotations.view'])->prefix('quotations')->group(function () {
                Route::get('/',          [QuotationController::class, 'index']);
                Route::get('/{id}',      [QuotationController::class, 'show']);

                Route::post('/',         [QuotationController::class, 'store'])
                    ->middleware('permission:quotations.create,sanctum');
                // What the lines on screen cost in another currency — read-only,
                // so whoever may draft a quotation may ask.
                Route::post('/reprice',  [QuotationController::class, 'reprice'])
                    ->middleware('permission:quotations.create,sanctum');
                // Owner revision of an issued quotation (super admin, checked in the controller).
                Route::put('/{id}/revise',    [QuotationController::class, 'revise'])->whereNumber('id');
                Route::get('/{id}/revisions', [QuotationController::class, 'revisions'])->whereNumber('id');
                Route::put('/{id}',      [QuotationController::class, 'update'])
                    ->middleware('permission:quotations.create,sanctum');
                Route::delete('/{id}',   [QuotationController::class, 'destroy'])
                    ->middleware('permission:quotations.delete,sanctum');
                Route::post('/{id}/issue', [QuotationController::class, 'issue'])
                    ->middleware('permission:quotations.issue,sanctum');
                Route::post('/{id}/accept', [QuotationController::class, 'accept'])
                    ->middleware('permission:quotations.issue,sanctum');
            });

            // ── Invoices ─────────────────────────────────────────────────────
            // The invoice stage of quotation → invoice → receipt (read views;
            // creation happens via quotation accept, payment via the order).
            Route::middleware(['permission:orders.view,sanctum', 'contacts.mask:orders.view'])->prefix('invoices')->group(function () {
                Route::get('/',      [InvoiceController::class, 'index']);
                Route::get('/{id}',  [InvoiceController::class, 'show']);
                // The super admin voids an unpaid invoice — its order is
                // cancelled and its quotation voided (owner, 2026-10-26). By
                // ROLE (owner.only), then a fresh step-up.
                Route::post('/{id}/void', [InvoiceController::class, 'void'])->whereNumber('id')
                    ->middleware(['owner.only', 'step.up']);
            });

            // ── Interest carts (pipeline, not sales) ─────────────────────────
            // Staff lookup for the "cart BH-XXXX" tokens Neema's WhatsApp
            // handoff hands customers. orders.view: whoever answers the till
            // answers the handoff.
            Route::get('/interest-carts', [\App\Http\Controllers\Api\InterestCartAdminController::class, 'index'])
                ->middleware(['permission:orders.view,sanctum', 'contacts.mask:orders.view']);

            // ── Customers ────────────────────────────────────────────────────
            // Phase 4A reveal: OUTSIDE the masked customers group — its answer
            // is the unmasked value, for one field, one reason, one sale.
            // Audited and capped inside (CustomerContactRevealController).
            Route::post('/customers/{id}/reveal', [\App\Http\Controllers\Api\CustomerContactRevealController::class, 'reveal'])
                ->whereNumber('id')
                ->middleware('permission:customers.view|pos.access,sanctum');

            Route::middleware(['permission:customers.view,sanctum', 'contacts.mask:customers.view'])->prefix('customers')->group(function () {
                // customers.view is the PICKER: enough to find and attach a
                // customer to a sale. The controller strips addresses, credit
                // and balances from index/show for callers without insights.
                Route::get('/',              [CustomerController::class, 'index'])
                    ->middleware('throttle:customer-search');
                Route::get('/directory', [\App\Http\Controllers\Api\CustomerDirectoryController::class, 'index'])
                    ->middleware(['permission:customers.insights,sanctum', 'permission:orders.view,sanctum', 'permission:quotations.view,sanctum', 'throttle:customer-search']);
                Route::post('/directory/profile', [\App\Http\Controllers\Api\CustomerDirectoryController::class, 'createProfile'])
                    ->middleware(['permission:customers.insights,sanctum', 'permission:orders.view,sanctum', 'permission:quotations.view,sanctum', 'permission:customers.create,sanctum']);
                // The phone book for Google Contacts: the owner account only,
                // password and two-step code typed each time (controller).
                Route::post('/export/google-contacts', [CustomerController::class, 'exportGoogleContacts']);
                Route::get('/{id}',          [CustomerController::class, 'show']);
                // Purchase history is the customer's financial profile —
                // manager territory, not the till's. (A /{id}/statistics route
                // used to sit here pointing at a method that never existed —
                // a guaranteed 500 with no frontend caller — now removed.)
                Route::get('/{id}/orders',   [CustomerController::class, 'customerOrders'])
                    ->middleware('permission:customers.insights,sanctum');

                Route::post('/',                      [CustomerController::class, 'store'])
                    ->middleware('permission:customers.create,sanctum');
                Route::post('/quick-create',          [CustomerController::class, 'quickCreate'])
                    ->middleware('permission:customers.create,sanctum');
                Route::put('/{id}',                   [CustomerController::class, 'update'])
                    ->middleware('permission:customers.edit,sanctum');
                Route::delete('/{id}',                [CustomerController::class, 'destroy'])
                    ->middleware('permission:customers.delete,sanctum');
                Route::put('/{id}/status',            [CustomerController::class, 'updateStatus'])
                    ->middleware('permission:customers.edit,sanctum');
                Route::post('/{id}/invite-to-portal', [CustomerController::class, 'inviteToPortal'])
                    ->middleware('permission:customers.invite,sanctum');
            });

            // ── Users ────────────────────────────────────────────────────────
            Route::middleware('permission:users.view,sanctum')->prefix('users')->group(function () {
                Route::get('/',         [UserController::class, 'index']);
                Route::get('/export',   [UserController::class, 'export'])->middleware('step.up');
                Route::get('/{id}',     [UserController::class, 'show']);
                Route::get('/{id}/permissions', [UserController::class, 'permissions']);

                Route::post('/',                    [UserController::class, 'store'])
                    ->middleware('permission:users.create,sanctum');
                Route::post('/bulk-update-status',  [UserController::class, 'bulkUpdateStatus'])
                    ->middleware('permission:users.edit,sanctum');
                Route::put('/{id}',                 [UserController::class, 'update'])
                    ->middleware('permission:users.edit,sanctum');
                Route::delete('/{id}',              [UserController::class, 'destroy'])
                    ->middleware('permission:users.delete,sanctum');
                Route::put('/{id}/role',            [UserController::class, 'updateRole'])
                    ->middleware(['permission:users.edit,sanctum', 'step.up']);

                // Another person's sign-in (Phase 4C): system_admin for Tier
                // 2–3, super_admin for anyone else — decided in the controller
                // (StaffAuthority). Resetting 2FA needs step-up.
                Route::post('/{id}/unlock',                    [UserSecurityController::class, 'unlock'])->whereNumber('id');
                Route::post('/{id}/2fa/reset',                 [UserSecurityController::class, 'resetTwoFactor'])->whereNumber('id')
                    ->middleware('step.up');
                Route::get('/{id}/sessions',                   [UserSecurityController::class, 'sessions'])->whereNumber('id');
                Route::post('/{id}/sessions/revoke-all',       [UserSecurityController::class, 'revokeAll'])->whereNumber('id');
                Route::post('/{id}/sessions/{tokenId}/revoke', [UserSecurityController::class, 'revoke'])->whereNumber('id')->whereNumber('tokenId');
                Route::get('/{id}/devices',                    [UserSecurityController::class, 'devices'])->whereNumber('id');
                Route::put('/{id}/devices/{deviceId}',         [UserSecurityController::class, 'renameDevice'])->whereNumber('id')->whereNumber('deviceId');
                Route::delete('/{id}/devices/{deviceId}',      [UserSecurityController::class, 'removeDevice'])->whereNumber('id')->whereNumber('deviceId');
                Route::put('/{id}/status',          [UserController::class, 'updateStatus'])
                    ->middleware('permission:users.edit,sanctum');
                Route::post('/{id}/reset-password', [UserController::class, 'resetPassword'])
                    ->middleware('permission:users.edit,sanctum');
                Route::post('/{id}/promote-to-staff', [UserController::class, 'promoteToStaff'])
                    ->middleware('permission:users.edit,sanctum');
            });

            // ── POS (admin-prefixed) ──────────────────────────────────────────
            // Receivables lives under the /pos prefix by history, not by
            // requirement. It was inside the pos.access group, so the till key
            // opened it — and finance_manager, whose job this actually is, has
            // no till and could not reach it at all.
            //
            // The rows are already bounded: outstandingBalances queries through
            // Eloquent, so the viewer scope applies. This decides who gets the
            // screen, which is a decision rather than a leak.
            Route::get('pos/outstanding-balances', [PosController::class, 'outstandingBalances'])
                ->middleware(['permission:receivables.view,sanctum', 'contacts.mask:receivables.view']);

            // EoD review — reading every cashier's report, acknowledging it.
            // Outside the pos.access group for the same reason as receivables:
            // finance reviews takings and holds no till. Was settings.view,
            // which tied reviewing takings to reading Setup. Commenting stays
            // in the pos group below: the AUTHOR answers there too, and
            // canDiscussEodReport authorises per report.
            Route::middleware(['permission:pos.eod_review,sanctum', 'contacts.mask:pos.eod_review'])->prefix('pos/reports')->group(function () {
                Route::get('eod-admin',                   [PosController::class, 'adminListEodReports']);
                Route::get('eod-admin/{id}',              [PosController::class, 'adminGetEodReport']);
                Route::post('eod-admin/{id}/acknowledge', [PosController::class, 'acknowledgeEodReport']);
            });

            // Till lifecycle back office (Phase 4B). Outside pos.access for the
            // same reason as EoD review: the accountant and finance reconcile
            // and correct tills without holding one. Who sees which till is
            // TillVisibility, inside the controller; each step carries its key.
            Route::middleware('permission:pos.access|pos.tills_view_all|pos.reconcile|pos.till_correction,sanctum')
                ->prefix('pos/tills')->group(function () {
                    Route::get('/',                  [TillController::class, 'index']);
                    Route::get('{id}',               [TillController::class, 'show'])->whereNumber('id');
                    Route::patch('{id}',             [TillController::class, 'update'])->whereNumber('id');
                    Route::post('{id}/finalize',     [TillController::class, 'finalize'])->whereNumber('id')
                        ->middleware('permission:pos.till_verify,sanctum');
                    Route::post('{id}/reconcile',    [TillController::class, 'reconcile'])->whereNumber('id')
                        ->middleware('permission:pos.reconcile,sanctum');
                    Route::post('{id}/corrections',  [TillController::class, 'storeCorrection'])->whereNumber('id')
                        ->middleware('permission:pos.till_correction,sanctum');
                });

            Route::middleware(['permission:pos.access,sanctum', 'contacts.mask:pos.access'])->prefix('pos')->group(function () {
                Route::get('outlets',                   [PosController::class, 'outlets']);
                Route::get('register/status',           [PosController::class, 'registerStatus']);
                Route::get('register/history',          [PosController::class, 'registerHistory']);
                Route::get('products',                  [PosController::class, 'products']);
                Route::get('products/search',           [PosController::class, 'searchProducts']);
                Route::get('suggestions',               [PosController::class, 'suggestions']);
                Route::get('sales',                     [PosController::class, 'sales']);
                Route::get('sales/{id}',                [PosController::class, 'saleDetail']);
                Route::get('returns',                   [PosController::class, 'returns']);
                Route::get('reports/daily',             [PosController::class, 'dailySummary']);
                Route::get('reports/user-eod',          [PosController::class, 'getUserEodReport']);
                Route::post('reports/user-eod',         [PosController::class, 'saveUserEodReport']);
                // EoD review (list, detail, acknowledge) moved above, outside
                // this group, on pos.eod_review. Delivery settings stay Setup.
                // Commenting is deliberately NOT review-gated: the clerk who
                // wrote the report must be able to answer the question asked of it.
                // Authorisation is per-report in canDiscussEodReport() — author or
                // anyone who reviews reports.
                Route::post('reports/eod/{id}/comments', [PosController::class, 'addEodReportComment']);
                Route::get('reports/eod-settings',      [PosController::class, 'getEodDeliverySettings'])
                    ->middleware('permission:settings.view,sanctum');
                Route::post('reports/eod-settings',     [PosController::class, 'saveEodDeliverySettings'])
                    ->middleware('permission:settings.edit,sanctum');
                Route::post('reports/eod-settings/test', [PosController::class, 'testEodDelivery'])
                    ->middleware('permission:settings.edit,sanctum');
                Route::get('customers/search',          [PosController::class, 'searchCustomers'])
                    ->middleware('throttle:customer-search');
                Route::get('pending-order/open',        [PosController::class, 'getOpenPendingOrder']);
                // Read-only, active-only shipping methods for the POS checkout picker.
                // Uses PosController (not ShippingController::adminMethods, which is
                // gated by settings.view — a back-office permission pos_clerk and
                // outlet_manager don't have). Same fix pattern as payment-methods:
                // checkout-facing reads must not depend on settings-management access.
                Route::get('shipping-methods',          [PosController::class, 'shippingMethods']);
                // Read-only checkout reference data: app_country (for
                // international-order detection) + tax_inclusive/default
                // rate/active rates. Reuses SettingController's cached
                // settings read, exposed through pos.access instead of
                // settings.view, which pos_clerk/outlet_manager don't have.
                // Same fix pattern as payment-methods and shipping-methods
                // above. NOTE: requires adding
                // SettingController::posCheckoutConfig() - see chat for the
                // method body, since SettingController.php itself wasn't
                // part of this edit's uploaded files.
                Route::get('checkout-config',           [SettingController::class, 'posCheckoutConfig']);

                // Transacting endpoints carry owner.no_transact: the owner's
                // accounts may watch the till but never work it (Phase 1B).
                Route::post('register/open',            [PosController::class, 'openRegister'])
                    ->middleware(['permission:pos.open_register,sanctum', 'owner.no_transact']);
                Route::post('register/close',           [PosController::class, 'closeRegister'])
                    ->middleware(['permission:pos.close_register,sanctum', 'owner.no_transact']);
                Route::post('sales',                    [PosController::class, 'createSale'])
                    ->middleware('owner.no_transact');
                Route::post('pending-order',            [PosController::class, 'createPendingOrder'])
                    ->middleware('owner.no_transact');
                Route::patch('pending-order/{id}',      [PosController::class, 'updatePendingOrder'])
                    ->middleware('owner.no_transact');
                Route::post('pending-order/{id}/pay',   [PosController::class, 'recordPosPay'])
                    ->middleware('owner.no_transact');
                Route::post('sales/{id}/void',          [PosController::class, 'voidSale'])
                    ->middleware(['permission:pos.void,sanctum', 'owner.no_transact']);
                Route::post('sales/{id}/dispatch',      [PosController::class, 'authorizeDispatch'])
                    ->middleware('permission:orders.authorize_dispatch,sanctum');
                Route::post('sales/{id}/email-receipt', [PosController::class, 'emailReceipt']);
                Route::post('returns',                  [PosController::class, 'processReturn'])
                    ->middleware(['permission:pos.returns,sanctum', 'owner.no_transact']);

                // Phase 4B part 2: a void or a return above is only a REQUEST.
                // The approver signs here, on this till, with their own PIN
                // (or from the Approvals inbox). No owner.no_transact: the
                // owner may APPROVE at a till, never ring.
                Route::get('sales/{id}/reversals',      [\App\Http\Controllers\Api\PosTillApprovalController::class, 'forSale'])
                    ->whereNumber('id');
                Route::get('approvals/{id}/approvers',  [\App\Http\Controllers\Api\PosTillApprovalController::class, 'approvers'])
                    ->whereNumber('id');
                Route::post('approvals/{id}/pin-sign',  [\App\Http\Controllers\Api\PosTillApprovalController::class, 'pinSign'])
                    ->whereNumber('id')->middleware('throttle:30,1');
            });

            // ── Inventory ────────────────────────────────────────────────────
            Route::middleware('permission:inventory.view,sanctum')->prefix('inventory')->group(function () {
                Route::get('/low-stock',             [InventoryController::class, 'lowStock']);
                Route::get('/low-stock-alerts',      [\App\Http\Controllers\Api\LowStockAlertsController::class, 'index']);
                Route::put('/low-stock-alerts/{id}/threshold', [\App\Http\Controllers\Api\LowStockAlertsController::class, 'updateThreshold'])
                    ->middleware('permission:inventory.adjust,sanctum');

                // Stock transfers
                Route::get('/transfers',               [StockTransfersController::class, 'index']);
                Route::get('/transfers/stats',         [StockTransfersController::class, 'index']);
                Route::get('/transfers/{id}',          [StockTransfersController::class, 'show']);
                Route::get('/transfers/{id}/audit-log',[StockTransfersController::class, 'auditLog']);
                Route::post('/transfers',              [StockTransfersController::class, 'store'])
                    ->middleware('permission:inventory.transfer,sanctum');
                Route::put('/transfers/{id}/approve',  [StockTransfersController::class, 'approve'])
                    ->middleware('permission:inventory.approve,sanctum');
                Route::put('/transfers/{id}/dispatch', [StockTransfersController::class, 'dispatch'])
                    ->middleware('permission:inventory.transfer,sanctum');
                Route::put('/transfers/{id}/receive',  [StockTransfersController::class, 'receive'])
                    ->middleware('permission:inventory.transfer,sanctum');
                Route::put('/transfers/{id}/cancel',   [StockTransfersController::class, 'cancel'])
                    ->middleware('permission:inventory.transfer,sanctum');

                // Stock adjustments
                Route::prefix('adjustments')->group(function () {
                    Route::get('/',              [StockAdjustmentsController::class, 'index']);
                    Route::get('/pending',       [StockAdjustmentsController::class, 'pending']);
                    Route::get('/reason-codes',  [StockAdjustmentsController::class, 'reasonCodes']);
                    Route::get('/stats',         [StockAdjustmentsController::class, 'index']);
                    Route::get('/{id}',          [StockAdjustmentsController::class, 'show']);
                    Route::get('/{id}/audit-log',[StockAdjustmentsController::class, 'auditLog']);
                    Route::post('/',             [StockAdjustmentsController::class, 'store'])
                        ->middleware('permission:inventory.adjust,sanctum');
                    Route::put('/{id}/approve',  [StockAdjustmentsController::class, 'approve'])
                        ->middleware('permission:inventory.approve,sanctum');
                    Route::put('/{id}/reject',   [StockAdjustmentsController::class, 'reject'])
                        ->middleware('permission:inventory.approve,sanctum');
                    Route::put('/{id}/reverse',  [StockAdjustmentsController::class, 'reverse'])
                        ->middleware('permission:inventory.approve,sanctum');
                });

                // Raw materials
                Route::prefix('materials')->group(function () {
                    Route::get('/',                  [\App\Http\Controllers\Api\RawMaterialsController::class, 'index']);
                    Route::get('/low-stock',         [\App\Http\Controllers\Api\RawMaterialsController::class, 'lowStock']);
                    Route::get('/{id}',              [\App\Http\Controllers\Api\RawMaterialsController::class, 'show']);
                    Route::get('/{id}/transactions', [\App\Http\Controllers\Api\RawMaterialsController::class, 'transactions']);
                    Route::post('/',                 [\App\Http\Controllers\Api\RawMaterialsController::class, 'store'])
                        ->middleware('permission:inventory.adjust,sanctum');
                    Route::put('/{id}',              [\App\Http\Controllers\Api\RawMaterialsController::class, 'update'])
                        ->middleware('permission:inventory.adjust,sanctum');
                    Route::delete('/{id}',           [\App\Http\Controllers\Api\RawMaterialsController::class, 'destroy'])
                        ->middleware('permission:inventory.adjust,sanctum');
                    Route::post('/{id}/receive',     [\App\Http\Controllers\Api\RawMaterialsController::class, 'receive'])
                        ->middleware('permission:procurement.receive,sanctum');
                    Route::post('/{id}/adjust',      [\App\Http\Controllers\Api\RawMaterialsController::class, 'adjust'])
                        ->middleware('permission:inventory.adjust,sanctum');
                });
            });

            // ── Stock Levels ──────────────────────────────────────────────────
            Route::middleware('permission:inventory.view,sanctum')->prefix('inventory/stock-levels')->group(function () {
                Route::get('/',                       [StockLevelsController::class, 'index']);
                Route::get('/by-product/{productId}', [StockLevelsController::class, 'byProduct']);
                Route::get('/{id}',                   [StockLevelsController::class, 'show']);
                Route::get('/{id}/history',           [StockLevelsController::class, 'history']);
                Route::post('/opening',               [StockLevelsController::class, 'setOpeningStock'])
                    ->middleware('permission:inventory.adjust,sanctum');
                Route::put('/{id}',                   [StockLevelsController::class, 'update'])
                    ->middleware('permission:inventory.adjust,sanctum');
            });

            // ── Product serials (per-item tracking) ────────────────────────────
            Route::middleware('permission:inventory.view,sanctum')->prefix('product-serials')->group(function () {
                Route::get('/',       [ProductSerialController::class, 'index']);
                Route::post('/reconcile', [ProductSerialController::class, 'reconcile'])
                    ->middleware('permission:inventory.adjust,sanctum');
                Route::get('/{id}',   [ProductSerialController::class, 'show']);
            });

            // ── Outlets ───────────────────────────────────────────────────────
            Route::middleware('permission:outlets.view,sanctum')->prefix('outlets')->group(function () {
                Route::get('/',                [OutletController::class, 'index']);
                Route::get('/{id}',            [OutletController::class, 'show']);
                Route::get('/{id}/statistics', [OutletController::class, 'statistics']);
                Route::post('/',               [OutletController::class, 'store'])
                    ->middleware('permission:outlets.create,sanctum');
                Route::put('/{id}',            [OutletController::class, 'update'])
                    ->middleware('permission:outlets.edit,sanctum');
                Route::delete('/{id}',         [OutletController::class, 'destroy'])
                    ->middleware('permission:outlets.delete,sanctum');
            });

            // ── Attendance (team time clock oversight) ──────────────────────────
            Route::middleware('permission:attendance.view_team,sanctum')->prefix('attendance')->group(function () {
                Route::get('/entries',      [TimeClockController::class, 'teamEntries']);
                Route::get('/entries/{id}', [TimeClockController::class, 'showEntry']);
                Route::get('/flagged',      [TimeClockController::class, 'flagged']);
                Route::get('/live',         [TimeClockController::class, 'live']);
                Route::get('/entries/{id}/trail', [TimeClockController::class, 'entryTrail'])->whereNumber('id'); // C1
                Route::get('/rules',        [\App\Http\Controllers\Api\AttendanceRulesController::class, 'show']);           // C1
                Route::put('/rules',        [\App\Http\Controllers\Api\AttendanceRulesController::class, 'update'])->middleware('permission:settings.edit,sanctum');
                // C2: automations, the kiosk tablets, punch photos
                Route::get('/automations',        [\App\Http\Controllers\Api\AutomationsController::class, 'index']);
                Route::put('/automations/{key}',  [\App\Http\Controllers\Api\AutomationsController::class, 'update'])->middleware('permission:settings.edit,sanctum');
                Route::put('/recognition-points', [\App\Http\Controllers\Api\AutomationsController::class, 'recognitionPoints'])->middleware('permission:settings.edit,sanctum'); // C3
                Route::get('/kiosks',             [\App\Http\Controllers\Api\KioskController::class, 'index'])->middleware('permission:attendance.manage,sanctum');
                Route::post('/kiosks',            [\App\Http\Controllers\Api\KioskController::class, 'store'])->middleware(['permission:attendance.manage,sanctum', 'step.up']);
                Route::delete('/kiosks/{id}',     [\App\Http\Controllers\Api\KioskController::class, 'destroy'])->whereNumber('id')->middleware('permission:attendance.manage,sanctum');
                Route::get('/entries/{id}/photo/{which}', [\App\Http\Controllers\Api\KioskController::class, 'photoLink'])->whereNumber('id')->whereIn('which', ['in', 'out']);

                Route::put('/entries/{id}', [TimeClockController::class, 'updateEntry'])
                    ->middleware('permission:attendance.manage,sanctum');
            });
            // ── People overview + requests queue (C1) ──
            Route::middleware('permission:attendance.view_team,sanctum')->prefix('people')->group(function () {
                Route::get('/overview',                         [\App\Http\Controllers\Api\PeopleOverviewController::class, 'show']);
                Route::get('/requests',                         [\App\Http\Controllers\Api\PeopleRequestsController::class, 'index']);
                Route::get('/requests/count',                   [\App\Http\Controllers\Api\PeopleRequestsController::class, 'count']);
                Route::post('/requests/fixes/{id}/{decision}',  [\App\Http\Controllers\Api\PeopleRequestsController::class, 'decideFix'])->whereNumber('id')->whereIn('decision', ['approve', 'decline'])->middleware('permission:attendance.manage,sanctum');
            });

            // ── Procurement ───────────────────────────────────────────────────
            Route::middleware('permission:procurement.view,sanctum')->group(function () {
                Route::prefix('suppliers')->group(function () {
                    Route::get('/',                     [SupplierController::class, 'index']);
                    Route::get('/export',               [SupplierController::class, 'export'])->middleware('step.up');
                    Route::get('/{id}',                 [SupplierController::class, 'show']);
                    Route::get('/{id}/purchase-orders', [SupplierController::class, 'purchaseOrders']);
                    Route::get('/{id}/performance',     [SupplierController::class, 'performance']);
                    Route::get('/{id}/contacts',        [SupplierController::class, 'contactHistory']);
                    Route::get('/{id}/documents',       [SupplierController::class, 'documents']);
                    Route::post('/',                    [SupplierController::class, 'store'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::put('/{id}',                 [SupplierController::class, 'update'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::delete('/{id}',              [SupplierController::class, 'destroy'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::put('/{id}/rating',          [SupplierController::class, 'updateRating'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::post('/{id}/contacts',       [SupplierController::class, 'addContact'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::post('/{id}/documents',      [SupplierController::class, 'uploadDocument'])
                        ->middleware('permission:procurement.create,sanctum');
                });

                Route::prefix('purchase-orders')->group(function () {
                    Route::get('/',              [PurchaseOrderController::class, 'index']);
                    Route::get('/statistics',    [PurchaseOrderController::class, 'statistics']);
                    // The New PO form's pre-fill: a product's variants and its KES cost in the PO's currency.
                    Route::get('/item-costs/{productId}', [PurchaseOrderController::class, 'itemCosts'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::get('/currencies',    [PurchaseOrderController::class, 'currencies'])
                        ->middleware('permission:procurement.create,sanctum');
                    // Payables: what is owed to suppliers, and paying it (not expenses).
                    Route::get('/payables',      [\App\Http\Controllers\Api\SupplierPaymentController::class, 'payables'])
                        ->middleware('permission:procurement.pay|reports.financial,sanctum');
                    Route::get('/payables/orders', [\App\Http\Controllers\Api\SupplierPaymentController::class, 'owedOrders'])
                        ->middleware('permission:procurement.pay|reports.financial,sanctum');
                    // Several orders marked paid at once: super admin (in the controller), re-confirmed.
                    Route::post('/payments/bulk', [\App\Http\Controllers\Api\SupplierPaymentController::class, 'bulk'])
                        ->middleware(['permission:procurement.pay,sanctum', 'step.up']);
                    Route::get('/{id}/payments', [\App\Http\Controllers\Api\SupplierPaymentController::class, 'index']);
                    Route::post('/{id}/payments', [\App\Http\Controllers\Api\SupplierPaymentController::class, 'store'])
                        ->middleware('permission:procurement.pay,sanctum');
                    Route::post('/{id}/payments/{paymentId}/void', [\App\Http\Controllers\Api\SupplierPaymentController::class, 'void'])
                        ->middleware('permission:procurement.pay_void,sanctum');
                    Route::get('/{id}',          [PurchaseOrderController::class, 'show']);
                    Route::get('/{id}/audit-log',[PurchaseOrderController::class, 'auditLog']);
                    Route::post('/',             [PurchaseOrderController::class, 'store'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::post('/{id}/items/{itemId}/move', [PurchaseOrderController::class, 'moveItem'])
                        ->whereNumber('id')->whereNumber('itemId')
                        ->middleware('permission:procurement.create,sanctum');
                    Route::post('/from-suggestions', [PurchaseOrderController::class, 'storeFromSuggestions'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::put('/{id}',          [PurchaseOrderController::class, 'update'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::delete('/{id}',       [PurchaseOrderController::class, 'destroy'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::post('/{id}/submit',  [PurchaseOrderController::class, 'submit'])
                        ->middleware('permission:procurement.create,sanctum');
                    Route::post('/{id}/approve', [PurchaseOrderController::class, 'approve'])
                        ->middleware('permission:procurement.approve,sanctum');
                    Route::post('/{id}/reject',  [PurchaseOrderController::class, 'reject'])
                        ->middleware('permission:procurement.approve,sanctum');
                    Route::post('/{id}/cancel',  [PurchaseOrderController::class, 'cancel'])
                        ->middleware('permission:procurement.create,sanctum');
                    // Several orders received at once; each goes through receive() below.
                    Route::post('/receive/bulk', [PurchaseOrderController::class, 'receiveBulk'])
                        ->middleware('permission:procurement.receive,sanctum');
                    Route::post('/{id}/receive', [PurchaseOrderController::class, 'receive'])
                        ->middleware('permission:procurement.receive,sanctum');
                    Route::post('/{id}/return',  [PurchaseOrderController::class, 'return'])
                        ->middleware('permission:procurement.receive,sanctum');
                    Route::patch('/{id}/status', [PurchaseOrderController::class, 'updateStatus'])
                        ->middleware('permission:procurement.approve,sanctum');
                    // Owner revisions (2026-10-16): the controller allows super_admin only.
                    Route::put('/{id}/revise',    [PurchaseOrderController::class, 'revise'])->whereNumber('id');
                    Route::get('/{id}/revisions', [PurchaseOrderController::class, 'revisions'])->whereNumber('id');
                });

                Route::prefix('grn')->group(function () {
                    Route::get('/',              [PurchaseOrderController::class, 'grnIndex']);
                    Route::get('/{id}',          [PurchaseOrderController::class, 'grnShow']);
                    Route::get('/{id}/pdf',      [PurchaseOrderController::class, 'grnPDF']);
                    Route::get('/{id}/audit-log',[PurchaseOrderController::class, 'grnAuditLog']);
                    Route::get('/{id}/revisions',   [PurchaseOrderController::class, 'grnRevisions'])->whereNumber('id');
                    Route::post('/{id}/corrections',[PurchaseOrderController::class, 'correctGrn'])->whereNumber('id');
                    Route::post('/{id}/print',   [PurchaseOrderController::class, 'printGRN'])
                        ->middleware('permission:procurement.receive,sanctum');
                });

                Route::prefix('purchase-returns')->group(function () {
                    Route::get('/',               [PurchaseOrderController::class, 'purchaseReturns']);
                    Route::get('/{id}',           [PurchaseOrderController::class, 'purchaseReturnDetails']);
                    Route::get('/{id}/audit-log', [PurchaseOrderController::class, 'purchaseReturnAuditLog']);
                    Route::post('/{id}/approve',  [PurchaseOrderController::class, 'approvePurchaseReturn'])
                        ->middleware('permission:procurement.approve,sanctum');
                    Route::post('/{id}/reject',   [PurchaseOrderController::class, 'rejectPurchaseReturn'])
                        ->middleware('permission:procurement.approve,sanctum');
                    Route::post('/{id}/complete', [PurchaseOrderController::class, 'completePurchaseReturn'])
                        ->middleware('permission:procurement.receive,sanctum');
                });
            });

            // ── Production ────────────────────────────────────────────────────
            Route::middleware('permission:production.view,sanctum')->group(function () {
                Route::prefix('production-orders')->group(function () {
                    Route::get('/',              [ProductionController::class, 'index']);
                    Route::get('/{id}',          [ProductionController::class, 'show']);
                    Route::get('/{id}/timeline', [ProductionController::class, 'timeline']);
                    Route::get('/{id}/messages', [ProductionController::class, 'getMessages']);
                    Route::get('/{id}/assignees',[ProductionController::class, 'assignees']);
                    Route::get('/{id}/audit-log',[ProductionController::class, 'auditLog']);
                    Route::get('/{id}/approvals',[ProductionController::class, 'approvalHistory']);

                    Route::post('/',                      [ProductionController::class, 'store'])
                        ->middleware('permission:production.raise_order,sanctum');
                    Route::put('/{id}',                   [ProductionController::class, 'update'])
                        ->middleware('permission:production.raise_order,sanctum');
                    // Colourway batches - defined at production time, atomically as a set.
                    Route::put('/{id}/batches',           [ProductionController::class, 'saveBatches'])
                        ->middleware('permission:production.raise_order,sanctum');
                    Route::post('/{id}/batches/{batchId}/images',   [ProductionController::class, 'uploadBatchImage'])
                        ->middleware('permission:production.raise_order,sanctum');
                    Route::delete('/{id}/batches/{batchId}/images', [ProductionController::class, 'deleteBatchImage'])
                        ->middleware('permission:production.raise_order,sanctum');
                    Route::post('/{id}/confirm',          [ProductionController::class, 'confirm'])
                        ->middleware('permission:production.confirm_order,sanctum');
                    Route::post('/{id}/assign',           [ProductionController::class, 'assign'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::put('/{id}/stage',             [ProductionController::class, 'updateStage'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::post('/{id}/materials',        [ProductionController::class, 'issueMaterials'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    // Where the job's materials come from: store or to buy.
                    Route::get('/{id}/material-sourcing',  [ProductionController::class, 'materialSourcing'])->whereNumber('id');
                    Route::post('/{id}/material-sourcing', [ProductionController::class, 'sourceMaterials'])->whereNumber('id')
                        ->middleware('permission:production.raise_order|production.manage_assignees,sanctum');
                    Route::post('/{id}/qc',               [ProductionController::class, 'qualityCheck'])
                        ->middleware('permission:production.submit_qc,sanctum');
                    Route::post('/{id}/rework',           [ProductionController::class, 'rework'])
                        ->middleware('permission:production.submit_qc,sanctum');
                    Route::post('/{id}/complete',         [ProductionController::class, 'complete'])
                        ->middleware('permission:production.approve_qc,sanctum');
                    Route::delete('/{id}',                [ProductionController::class, 'destroy'])
                        ->middleware('permission:production.confirm_order,sanctum');
                    Route::delete('/{id}/force',          [ProductionController::class, 'forceDelete'])
                        ->middleware('permission:production.delete_order,sanctum');
                    Route::post('/{id}/cancel',           [ProductionController::class, 'destroy'])
                        ->middleware('permission:production.confirm_order,sanctum');
                    Route::post('/{id}/regenerate-tasks', [ProductionController::class, 'regenerateTasks'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::post('/{id}/messages',         [ProductionController::class, 'postMessage']);
                    Route::post('/{id}/assignees',        [ProductionController::class, 'addAssignee'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::delete('/{orderId}/assignees/{userId}', [ProductionController::class, 'removeAssignee'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::post('/{id}/approvals',        [ProductionController::class, 'recordApproval'])
                        ->middleware('permission:production.approve_qc,sanctum');
                });

                Route::prefix('production')->group(function () {
                    Route::get('/schedule',               [ProductionController::class, 'schedule']);
                    Route::get('/auto-assignees',         [ProductionController::class, 'autoAssignees']);
                    Route::post('/auto-assignees',        [ProductionController::class, 'createAutoAssignee'])
                        ->middleware('permission:production.configure_auto_assignees,sanctum');
                    Route::delete('/auto-assignees/{id}', [ProductionController::class, 'deleteAutoAssignee'])
                        ->middleware('permission:production.configure_auto_assignees,sanctum');
                });

                Route::prefix('production-tasks')->group(function () {
                    Route::get('/',              [ProductionController::class, 'allTasks']);
                    Route::post('/',             [ProductionController::class, 'createTask'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::put('/{id}',          [ProductionController::class, 'updateTaskDetails'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::delete('/{id}',       [ProductionController::class, 'deleteTask'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::put('/{id}/reassign', [ProductionController::class, 'reassignTask'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                });

                Route::prefix('material-allocations')->group(function () {
                    Route::get('/',                                  [ProductionController::class, 'allocations']);
                    Route::post('/production-orders/{id}/allocate', [ProductionController::class, 'allocateMaterials'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::put('/{id}',                             [ProductionController::class, 'updateAllocation'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                    Route::delete('/{id}',                          [ProductionController::class, 'deleteAllocation'])
                        ->middleware('permission:production.manage_assignees,sanctum');
                });

                // reorder must be declared before apiResource so Laravel does not
                // match the literal string "reorder" as the {product_stage} parameter.
                Route::put('/product-stages/reorder', [ProductStageController::class, 'reorder'])
                    ->middleware('permission:production.configure_auto_assignees,sanctum');
                // Was gated by nothing beyond the outer production.view - meaning
                // any role with mere read access to production orders (e.g.
                // tailor, whose intended scope is "production worker workspace
                // only") could create/edit/delete production stages, which are
                // pipeline-wide configuration shared by every production order
                // company-wide, not a per-order action. Reusing
                // production.configure_auto_assignees since it already gates
                // the other pipeline-configuration actions (auto-assignees,
                // stage reorder) right next to this.
                Route::apiResource('product-stages', ProductStageController::class)
                    ->except(['index', 'show'])
                    ->middleware('permission:production.configure_auto_assignees,sanctum');
                Route::get('/product-stages',         [ProductStageController::class, 'index']);
                Route::get('/product-stages/{id}',    [ProductStageController::class, 'show']);
            });

            // ── Payments ─────────────────────────────────────────────────────
            Route::middleware(['permission:payments.view,sanctum', 'contacts.mask:payments.view'])->group(function () {
                // The ledger is NOT the same capability as seeing a payment on
                // an order. payments.view is held by every cashier so they can
                // record a takings; payments.transactions — "View the full
                // payment transaction ledger and analytics" — was defined for
                // this group and then never wired up, so the whole group,
                // including its CSV export, sat behind the cashier's key.
                Route::prefix('payment-transactions')->group(function () {
                    // Reading the ledger — the list, its analytics, its export
                    // and a row's detail — is the capability payments.transactions
                    // names. Acting on ONE payment is not: refund, void and
                    // reassign keep their own permissions below, because
                    // reversing a payment you are already handling is a
                    // different job from reading every payment in the group.
                    Route::middleware('permission:payments.transactions,sanctum')->group(function () {
                        Route::get('/',          [PaymentController::class, 'allTransactions'])->middleware('money.today');
                        Route::get('/analytics', [PaymentController::class, 'transactionAnalytics'])->middleware('money.today');
                        Route::get('/export',    [PaymentController::class, 'exportTransactions'])->middleware(['step.up', 'money.today']);
                        Route::get('/{id}',      [PaymentController::class, 'transactionDetails']);
                    });
                    Route::post('/{id}/refund',    [PaymentController::class, 'refundTransaction'])
                        ->middleware('permission:orders.refund,sanctum');
                    // Phase 3B: voiding or moving a payment is a REQUEST that
                    // finance executes when the approval engine has its
                    // signatures (≤ KES 50,000 finance; above, + super admin).
                    // The old endpoints still answer — for the keys that could
                    // act directly before — but they now ask, not act.
                    Route::post('/{id}/void',      [PaymentController::class, 'voidPayment'])
                        ->middleware('permission:payments.void,sanctum');
                    Route::post('/{id}/reassign',  [PaymentController::class, 'reassignPayment'])
                        ->middleware('permission:payments.reassign,sanctum');
                    Route::post('/{id}/void-request',     [PaymentController::class, 'voidPayment'])
                        ->middleware('permission:payments.request_void|payments.void,sanctum');
                    Route::post('/{id}/reassign-request', [PaymentController::class, 'reassignPayment'])
                        ->middleware('permission:payments.request_reassign|payments.reassign,sanctum');
                });

                Route::prefix('payments')->group(function () {
                    Route::get('/pending-approval',          [PaymentApprovalController::class, 'pendingApprovals']);
                    // Every cash payment in the group for a date range, with
                    // customer names, phone numbers and order totals. That is a
                    // finance report, and payments.view — the key every cashier
                    // holds to record a takings — is not the right lock for it.
                    // Same mistake as the transactions ledger, missed the first
                    // time because only the payment-transactions prefix moved.
                    Route::get('/cash-report',               [PaymentApprovalController::class, 'cashReport'])
                        ->middleware(['permission:payments.transactions,sanctum', 'money.today']);
                    Route::get('/{id}/proof',                [PaymentApprovalController::class, 'serveProof']);
                    Route::post('/{id}/upload-proof',        [PaymentApprovalController::class, 'uploadProof'])
                        ->middleware('permission:payments.upload_proof,sanctum');
                    Route::post('/{id}/approve',             [PaymentApprovalController::class, 'approve'])
                        ->middleware('permission:payments.approve_international,sanctum');
                    Route::post('/{id}/reject',              [PaymentApprovalController::class, 'reject'])
                        ->middleware('permission:payments.approve_international,sanctum');
                    Route::post('/{paymentId}/verify-mpesa',    [PaymentController::class, 'verifyMpesa'])
                        ->middleware('permission:payments.approve_international,sanctum');
                    Route::post('/{paymentId}/verify-paystack', [PaymentController::class, 'verifyPaystack'])
                        ->middleware('permission:payments.record,sanctum');
                });
            });

            // ── Tax rates ─────────────────────────────────────────────────────
            // Phase 3C: finance (settings.financial_propose) reads tax rates and
            // PROPOSES what one charges; the controller sends rate / active /
            // default through a tax_rate_change proposal the super admin signs.
            Route::middleware('permission:settings.view|settings.financial_propose,sanctum')->prefix('tax-rates')->group(function () {
                Route::get('/',            [TaxRateController::class, 'index']);
                Route::get('/{id}',        [TaxRateController::class, 'show']);
                Route::post('/',           [TaxRateController::class, 'store'])
                    ->middleware(['permission:settings.edit,sanctum', 'step.up']);
                Route::put('/{id}',        [TaxRateController::class, 'update'])
                    ->middleware(['permission:settings.edit|settings.financial_propose,sanctum', 'step.up']);
                Route::delete('/{id}',     [TaxRateController::class, 'destroy'])
                    ->middleware(['permission:settings.edit,sanctum', 'step.up']);
                Route::put('/{id}/toggle', [TaxRateController::class, 'toggleStatus'])
                    ->middleware(['permission:settings.edit|settings.financial_propose,sanctum', 'step.up']);
            });

            // ── Shipping ──────────────────────────────────────────────────────
            // Technical reference data (Phase 2): setup.technical reads and
            // edits it without opening the rest of Setup; settings.view still
            // reads it and settings.edit still edits it.
            Route::middleware('permission:settings.view|setup.technical,sanctum')->prefix('shipping')->group(function () {
                Route::get('/zones',                          [ShippingController::class, 'adminZones']);
                Route::get('/zones/{id}',                     [ShippingController::class, 'showZone']);
                Route::get('/zones/{id}/countries',           [ShippingController::class, 'zoneCountries']);
                Route::get('/methods',                        [ShippingController::class, 'adminMethods']);
                Route::post('/zones',                         [ShippingController::class, 'createZone'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::put('/zones/{id}',                     [ShippingController::class, 'updateZone'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::delete('/zones/{id}',                  [ShippingController::class, 'deleteZone'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::post('/zones/{id}/countries',          [ShippingController::class, 'addCountries'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::delete('/zones/{id}/countries/{code}', [ShippingController::class, 'removeCountry'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::post('/methods',                       [ShippingController::class, 'createMethod'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::put('/methods/{id}',                   [ShippingController::class, 'updateMethod'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
                Route::delete('/methods/{id}',                [ShippingController::class, 'deleteMethod'])
                    ->middleware('permission:settings.edit|setup.technical,sanctum');
            });

            // ── Content pages ─────────────────────────────────────────────────
            Route::middleware('permission:settings.edit,sanctum')->prefix('pages')->group(function () {
                Route::post('/',               [ContentPageController::class, 'store']);
                Route::put('/{id}',            [ContentPageController::class, 'update']);
                Route::delete('/{id}',         [ContentPageController::class, 'destroy']);
                Route::post('/{id}/publish',   [ContentPageController::class, 'publish']);
                Route::post('/{id}/unpublish', [ContentPageController::class, 'unpublish']);
                Route::post('/{id}/duplicate', [ContentPageController::class, 'duplicate']);
            });

            // ── Expenses ─────────────────────────────────────────────────────
            Route::middleware('permission:expenses.view,sanctum')->prefix('expenses')->group(function () {
                Route::get('/categories',      [ExpenseController::class, 'categories']);
                Route::get('/budgets',         [ExpenseController::class, 'budgets']);
                Route::get('/summary',         [ExpenseController::class, 'summary']);

                // ── Imprest (petty-cash float) — before /{id} so "imprest" is not an id.
                // Who may do what is enforced in ImprestController / ImprestService
                // (custodian, super admin), on top of these route permissions.
                Route::prefix('imprest')->group(function () {
                    Route::get('/',                        [ImprestController::class, 'index']);
                    Route::get('/unresolved',              [ImprestController::class, 'unresolved']);
                    Route::post('/',                       [ImprestController::class, 'store']);
                    Route::put('/{id}',                    [ImprestController::class, 'update'])->whereNumber('id');
                    Route::get('/{id}/statement',          [ImprestController::class, 'statement'])->whereNumber('id');
                    Route::get('/{id}/topups',             [ImprestController::class, 'topups'])->whereNumber('id');
                    Route::get('/{id}/unreplenished',      [ImprestController::class, 'unreplenished'])->whereNumber('id');
                    Route::get('/{id}/counts',             [ImprestController::class, 'counts'])->whereNumber('id');
                    Route::post('/{id}/topups',            [ImprestController::class, 'requestTopup'])->whereNumber('id')
                        ->middleware('permission:expenses.create,sanctum');
                    Route::post('/{id}/topups/direct',     [ImprestController::class, 'sendDirect'])->whereNumber('id');
                    Route::post('/{id}/counts',            [ImprestController::class, 'recordCount'])->whereNumber('id');
                    Route::post('/topups/{uuid}/send',     [ImprestController::class, 'send'])->whereUuid('uuid');
                    Route::post('/topups/{uuid}/receive',  [ImprestController::class, 'receive'])->whereUuid('uuid');
                    Route::post('/topups/{uuid}/decline',  [ImprestController::class, 'decline'])->whereUuid('uuid');
                    Route::post('/topups/{uuid}/cancel',   [ImprestController::class, 'cancelTopup'])->whereUuid('uuid');
                    Route::post('/counts/{countId}/decide',[ImprestController::class, 'decideCount'])->whereNumber('countId');
                });
                Route::post('/{id}/imprest-resolution', [ImprestController::class, 'resolve'])->whereNumber('id');

                Route::get('/',                [ExpenseController::class, 'index']);
                // Learned suggestions for the New Expense form (before /{id}).
                Route::get('/suggestions',     [ExpenseController::class, 'suggestions'])
                    ->middleware('permission:expenses.create,sanctum');
                Route::get('/{id}',            [ExpenseController::class, 'show']);
                Route::get('/{id}/receipt',    [ExpenseController::class, 'downloadReceipt']);
                Route::get('/{id}/attachments/{attachmentId}', [ExpenseController::class, 'attachmentLink'])
                    ->whereNumber('id')->whereNumber('attachmentId');

                Route::post('/categories',     [ExpenseController::class, 'storeCategory'])
                    ->middleware('permission:expenses.budgets,sanctum');
                Route::put('/categories/{id}', [ExpenseController::class, 'updateCategory'])
                    ->middleware('permission:expenses.budgets,sanctum');
                Route::post('/budgets',        [ExpenseController::class, 'storeBudget'])
                    ->middleware('permission:expenses.budgets,sanctum');
                Route::put('/budgets/{id}',    [ExpenseController::class, 'updateBudget'])
                    ->middleware('permission:expenses.budgets,sanctum');
                Route::post('/',               [ExpenseController::class, 'store'])
                    ->middleware('permission:expenses.create,sanctum');
                Route::put('/{id}',            [ExpenseController::class, 'update'])
                    ->middleware('permission:expenses.edit,sanctum');
                Route::delete('/{id}',         [ExpenseController::class, 'destroy'])
                    ->middleware('permission:expenses.delete,sanctum');
                Route::post('/{id}/submit',    [ExpenseController::class, 'submit'])
                    ->middleware('permission:expenses.create,sanctum');
                Route::post('/{id}/cancel',    [ExpenseController::class, 'cancel'])
                    ->middleware('permission:expenses.edit,sanctum');
                Route::post('/{id}/approve',   [ExpenseController::class, 'approve'])
                    ->middleware('permission:expenses.approve,sanctum');
                Route::post('/{id}/reject',    [ExpenseController::class, 'reject'])
                    ->middleware('permission:expenses.approve,sanctum');
                Route::post('/{id}/mark-paid', [ExpenseController::class, 'markPaid'])
                    ->middleware('permission:expenses.approve,sanctum');
                // Back to its maker with a note; whoever may reject it now may do this.
                Route::post('/{id}/request-changes', [ExpenseController::class, 'requestChanges'])
                    ->whereNumber('id')->middleware('permission:expenses.approve,sanctum');
                // Approve / reject / request changes / mark paid on up to 100 at
                // once; each item runs its single action's own path and rules.
                Route::post('/bulk',           [ExpenseController::class, 'bulk'])
                    ->middleware('permission:expenses.approve,sanctum');
                Route::post('/{id}/receipt',   [ExpenseController::class, 'uploadReceipt'])
                    ->middleware('permission:expenses.create,sanctum');
                // Evidence: photos and documents, append-only (2026-10-16).
                Route::post('/{id}/attachments', [ExpenseController::class, 'storeAttachment'])->whereNumber('id')
                    ->middleware('permission:expenses.create,sanctum');
                Route::delete('/{id}/attachments/{attachmentId}', [ExpenseController::class, 'removeAttachment'])
                    ->whereNumber('id')->whereNumber('attachmentId')->middleware('permission:expenses.create,sanctum');
            });

            // ── Reports ───────────────────────────────────────────────────────
            // One permission per report page (role hardening 3A, plan §6): the
            // single front door reports.view opened every page to anyone who
            // held it. Each group below names its page with report.page:<page>
            // — first in the chain, so a caller without the page is refused
            // before their input is read — and an endpoint belongs to the page
            // that renders it. See App\Support\ReportPages.
            // report.window: one date contract for the whole section — a
            // caller using the other page's spelling got a different window
            // back, silently (D4). See NormalisesReportWindow.
            $reportPage = fn (string $page) => ["report.page:{$page}", 'report.business_wide', 'report.window', 'report.snapshot', 'report.contacts'];

            // Shared by every page: the outlet filter, and the schedule list
            // (filtered to the pages the caller can open). Drills inherit the
            // page they are opened from — RequiresReportPage reads {metric}.
            Route::middleware($reportPage('any'))->prefix('reports')->group(function () {
                Route::get('/outlets',         [\App\Http\Controllers\Api\ExecutiveReportController::class, 'outlets']);
                Route::get('/schedules',       [ReportController::class, 'listSchedules']);
                // A schedule mails a file: saveSchedule/deleteSchedule check the
                // named page's export rule (view + reports.export, or
                // export_supply on Inventory / Procurement).
                Route::post('/schedules',         [ReportController::class, 'saveSchedule'])
                    ->middleware('permission:reports.export|reports.export_supply,sanctum');
                Route::delete('/schedules/{id}',  [ReportController::class, 'deleteSchedule'])
                    ->middleware('permission:reports.export|reports.export_supply,sanctum');
                // Legacy stubs (410): no file comes out of them, but they stay
                // behind a report page and an export right like any file door.
                Route::post('/export/pdf',     [ReportController::class, 'exportPDF'])
                    ->middleware('permission:reports.export|reports.export_supply,sanctum');
                Route::post('/export/excel',   [ReportController::class, 'exportExcel'])
                    ->middleware(['permission:reports.export|reports.export_supply,sanctum', 'step.up']);
            });
            Route::middleware($reportPage('drill'))->prefix('reports')->group(function () {
                Route::get('/drill/{metric}',  [\App\Http\Controllers\Api\ExecutiveReportController::class, 'drill']);
            });

            // Executive Overview.
            Route::middleware($reportPage('executive'))->prefix('reports')->group(function () {
                Route::get('/executive',       [\App\Http\Controllers\Api\ExecutiveReportController::class, 'executive']);
                Route::get('/engine-room',     [\App\Http\Controllers\Api\ExecutiveReportController::class, 'engineRoom']);
            });

            // Sales & Orders (Unconfirmed is its tab; the dashboard's revenue
            // row reads the same figures, so it follows this page too).
            Route::middleware($reportPage('sales'))->prefix('reports')->group(function () {
                Route::get('/dashboard/kpis',  [ReportController::class, 'dashboardKPIs']);
                Route::get('/outcomes',        [\App\Http\Controllers\Api\ExecutiveReportController::class, 'outcomes']);
                Route::get('/collections',     [\App\Http\Controllers\Api\ExecutiveReportController::class, 'collections']);
                Route::get('/attach-rates',    [\App\Http\Controllers\Api\ExecutiveReportController::class, 'attachRates']);
                Route::get('/international',   [\App\Http\Controllers\Api\ExecutiveReportController::class, 'international']);
                Route::get('/order-pipeline',  [\App\Http\Controllers\Api\ExecutiveReportController::class, 'orderPipeline']);
                Route::prefix('sales')->group(function () {
                    Route::get('/summary',           [ReportController::class, 'salesSummary']);
                    Route::get('/ledger',            [ReportController::class, 'salesLedger']);
                    Route::get('/by-product',        [ReportController::class, 'salesByProduct']);
                    Route::get('/by-category',       [ReportController::class, 'salesByCategory']);
                    Route::get('/by-customer',       [ReportController::class, 'salesByCustomer']);
                    Route::get('/by-outlet',         [ReportController::class, 'salesByOutlet']);
                    Route::get('/by-payment-method', [ReportController::class, 'salesByPaymentMethod']);
                    Route::get('/returns',           [ReportController::class, 'salesReturns']);
                });
            });

            // Customers & Neema.
            Route::middleware($reportPage('customers'))->prefix('reports')->group(function () {
                Route::get('/customer-intelligence',    [\App\Http\Controllers\Api\ExecutiveReportController::class, 'customerIntelligence']);
                Route::get('/replenishment',            [\App\Http\Controllers\Api\ExecutiveReportController::class, 'replenishment']);
                Route::get('/institutions',             [\App\Http\Controllers\Api\ExecutiveReportController::class, 'institutions']);
                Route::get('/win-back',                 [\App\Http\Controllers\Api\ExecutiveReportController::class, 'winBack']);
                Route::get('/second-purchase',          [\App\Http\Controllers\Api\ExecutiveReportController::class, 'secondPurchase']);
                // A WRITE, and a phone-to-revenue lookup for any number given:
                // it belongs to whoever works the customer book, not to every
                // report reader (cycle 9).
                Route::post('/win-back/outreach',       [\App\Http\Controllers\Api\ExecutiveReportController::class, 'winBackOutreach'])
                    ->middleware('permission:customers.insights,sanctum');
                Route::get('/outreach-log',             [\App\Http\Controllers\Api\ExecutiveReportController::class, 'outreachLog']);
                // Neema (AI agent) performance: leads funnel, lead→order
                // conversion, WhatsApp revenue, contacts, message volume — a
                // tab of Customers & Neema, though its path says sales.
                Route::get('/sales/neema',              [ReportController::class, 'salesNeema']);
                Route::prefix('customers')->group(function () {
                    Route::get('/analytics',      [ReportController::class, 'customerAnalytics']);
                    Route::get('/summary',        [ReportController::class, 'customerSummary']);
                    Route::get('/aging',          [ReportController::class, 'customerAging']);
                    Route::get('/lifetime-value', [ReportController::class, 'customerLifetimeValue']);
                    Route::get('/retention',      [ReportController::class, 'customerRetention']);
                });
            });

            // Finance & Cash — reports.financial, as it has long been. The
            // Finance group (P&L, revenue, tax, cash-flow) was split from
            // reports.view because SyncPermissions withholds it from the
            // outlet and procurement roles; financial-intelligence checks it
            // in the controller as well.
            Route::middleware($reportPage('financial'))->prefix('reports')->group(function () {
                Route::get('/financial-intelligence',   [\App\Http\Controllers\Api\ExecutiveReportController::class, 'financialIntelligence']);
                Route::prefix('financial')->group(function () {
                    Route::get('/tax',         [EnhancedReportController::class, 'taxReport']);
                    Route::get('/cash-flow',  [EnhancedReportController::class, 'cashFlow']);
                    Route::get('/profit-loss', [ReportController::class, 'profitLoss']);
                    Route::get('/revenue',     [ReportController::class, 'revenue']);
                    Route::get('/expenses',    [ReportController::class, 'expenses']);
                });
            });

            // Production & Fulfilment.
            Route::middleware($reportPage('production'))->prefix('reports')->group(function () {
                Route::get('/production-intelligence', [\App\Http\Controllers\Api\ExecutiveReportController::class, 'productionIntelligence']);
                Route::prefix('production')->group(function () {
                    Route::get('/summary',             [ReportController::class, 'productionSummary']);
                    Route::get('/efficiency',          [ReportController::class, 'productionEfficiency']);
                    Route::get('/tailor-productivity', [ReportController::class, 'tailorProductivity']);
                    // Gross profit, net profit and margins per product: the
                    // financial figures every other page keeps behind
                    // reports.financial (cycle 9) — on top of the page's own.
                    Route::get('/costing-summary',     [ReportController::class, 'productionCostingSummary'])
                        ->middleware('permission:reports.financial,sanctum');
                    Route::get('/costing/{id}',        [ReportController::class, 'productCostingReport'])
                        ->middleware('permission:reports.financial,sanctum');
                });
            });

            // Inventory.
            Route::middleware($reportPage('inventory'))->prefix('reports')->group(function () {
                Route::get('/inventory-intelligence',   [\App\Http\Controllers\Api\ExecutiveReportController::class, 'inventoryIntelligence']);
                Route::get('/stockout-loss',            [\App\Http\Controllers\Api\ExecutiveReportController::class, 'stockoutLoss']);
                Route::prefix('inventory')->group(function () {
                    Route::get('/stock-on-hand', [ReportController::class, 'stockOnHand']);
                    Route::get('/low-stock',     [ReportController::class, 'lowStockReport']);
                    Route::get('/valuation',     [EnhancedReportController::class, 'inventoryValuation']);
                    Route::get('/aging',         [ReportController::class, 'inventoryAging']);
                    Route::get('/movement',      [ReportController::class, 'inventoryMovement']);
                });
            });

            // Procurement & Suppliers.
            Route::middleware($reportPage('procurement'))->prefix('reports')->group(function () {
                Route::get('/procurement-intelligence', [\App\Http\Controllers\Api\ExecutiveReportController::class, 'procurementIntelligence']);
                Route::get('/seasonal-demand',          [\App\Http\Controllers\Api\ExecutiveReportController::class, 'seasonalDemand']);
                Route::get('/purchase-orders', [ReportController::class, 'purchaseOrderReport']);
            });

            // Staff, Outlets & Performance.
            Route::middleware($reportPage('performance'))->prefix('reports')->group(function () {
                Route::get('/performance',     [\App\Http\Controllers\Api\ExecutiveReportController::class, 'performance']);
            });

            // Audit & Data Quality.
            Route::middleware($reportPage('data_quality'))->prefix('reports')->group(function () {
                Route::get('/data-quality',    [\App\Http\Controllers\Api\ExecutiveReportController::class, 'dataQuality']);
            });

            // Business Explorer.
            Route::middleware($reportPage('explorer'))->prefix('reports')->group(function () {
                Route::get('/explorer',        [\App\Http\Controllers\Api\ExecutiveReportController::class, 'explorer']);
                Route::get('/explorer/orders', [\App\Http\Controllers\Api\ExecutiveReportController::class, 'explorerOrders']);
            });

            // ── Discount limits (owner, 2026-10-10) ─────────────────────────
            // The most each role may give as a discount when they choose to.
            // The super_admin's alone, by ROLE (owner.only — the same test as
            // DiscountRule::isOwner(), not role:super_admin, which reads only a
            // person's first role); a save needs a fresh step-up. Outside the
            // settings.view group below on purpose: no permission opens it.
            Route::middleware('owner.only')->prefix('settings/discount-limits')->group(function () {
                Route::get('/', [\App\Http\Controllers\Api\DiscountLimitController::class, 'index']);
                Route::put('/', [\App\Http\Controllers\Api\DiscountLimitController::class, 'update'])->middleware('step.up');
            });

            // ── Settings ────────────────────────────────────────────────────
            // Was hardcoded to role:super_admin|admin, which meant granting
            // settings.view / settings.edit to any other role (e.g. via a
            // custom role built in the Roles UI) silently did nothing here -
            // the nav item would show (Sidebar gates on settings.view) but
            // every call would 403. Now genuinely permission-gated, matching
            // every other module and matching what settings.edit already
            // implies (settings.view) via PermissionDependencyService.
            Route::middleware('permission:settings.view,sanctum')->prefix('settings')->group(function () {
                Route::get('/',                    [SettingController::class, 'index']);
                Route::get('/payment-providers',   [SettingController::class, 'paymentProviders']);
                Route::get('/email',               [SettingController::class, 'emailSettings']);
                Route::get('/tax',                 [SettingController::class, 'taxSettings']);
                Route::get('/maintenance',         [SettingController::class, 'maintenanceMode']);

                Route::middleware(['permission:settings.edit,sanctum', 'step.up'])->group(function () {
                    Route::put('/',                    [SettingController::class, 'update']);
                    Route::post('/logo',               [SettingController::class, 'uploadLogo']);
                    Route::put('/payment-providers',   [SettingController::class, 'updatePaymentProviders']);
                    Route::put('/email',               [SettingController::class, 'updateEmailSettings']);
                    Route::post('/test-email',         [SettingController::class, 'testEmail']);
                    Route::put('/languages',           [SettingController::class, 'updateLanguages']);
                    Route::put('/currencies',          [SettingController::class, 'updateCurrencies']);
                    Route::post('/cache/clear',        [SettingController::class, 'clearCache']);
                    Route::post('/maintenance/toggle', [SettingController::class, 'toggleMaintenanceMode']);
                });
            });

            // ── PDF Document Generation ───────────────────────────────────────
            // GET /api/v1/admin/pdf/{type}/{id}  → streams application/pdf
            Route::prefix('pdf')->name('pdf.')->group(function () {

                // Procurement
                Route::get('/purchase-orders/{id}',  [DocumentPdfController::class, 'purchaseOrder'])
                    ->middleware('permission:procurement.view,sanctum')
                    ->name('purchase-order');
                Route::get('/grn/{id}',              [DocumentPdfController::class, 'grn'])
                    ->middleware('permission:procurement.view,sanctum')
                    ->name('grn');
                Route::get('/purchase-returns/{id}', [DocumentPdfController::class, 'purchaseReturn'])
                    ->middleware('permission:procurement.view,sanctum')
                    ->name('purchase-return');

                // Orders & Sales
                Route::get('/orders/{id}',           [DocumentPdfController::class, 'order'])
                    ->middleware('permission:orders.view,sanctum')
                    ->name('order');
                Route::get('/orders/{id}/invoice',   [DocumentPdfController::class, 'invoice'])
                    ->middleware('permission:orders.view,sanctum')
                    ->name('invoice');
                Route::get('/orders/{id}/receipt',   [DocumentPdfController::class, 'orderReceipt'])
                    ->middleware('permission:orders.view,sanctum')
                    ->name('order-receipt');
                Route::get('/quotations/{id}',       [DocumentPdfController::class, 'quotation'])
                    ->middleware('permission:quotations.view,sanctum')
                    ->name('quotation');
                Route::get('/receipts/{id}',         [DocumentPdfController::class, 'receipt'])
                    ->middleware('permission:orders.view,sanctum')
                    ->name('receipt');
                Route::get('/returns/{id}',          [DocumentPdfController::class, 'orderReturn'])
                    ->middleware('permission:orders.manage_returns,sanctum')
                    ->name('order-return');

                // Logistics
                Route::get('/shipments/{id}',        [DocumentPdfController::class, 'shipment'])
                    ->middleware('permission:shipment.view,sanctum')
                    ->name('shipment');

                // Production
                Route::get('/production-orders/{id}',[DocumentPdfController::class, 'productionOrder'])
                    ->middleware('permission:production.view,sanctum')
                    ->name('production-order');

                // Inventory
                Route::get('/stock-transfers/{id}',  [DocumentPdfController::class, 'stockTransfer'])
                    ->middleware('permission:inventory.view,sanctum')
                    ->name('stock-transfer');
                Route::get('/stock-adjustments/{id}',[DocumentPdfController::class, 'stockAdjustment'])
                    ->middleware('permission:inventory.view,sanctum')
                    ->name('stock-adjustment');

                // Expenses
                Route::get('/expenses/{id}',         [DocumentPdfController::class, 'expense'])
                    ->middleware('permission:expenses.view,sanctum')
                    ->name('expense');
            });

            // ── Report PDFs ───────────────────────────────────────────────────
            // GET /api/v1/admin/reports/pdf/{type}?start_date=&end_date=
            // Runs queries server-side and streams a formatted PDF binary.
            // report.window here too: the PRINTED report had its own copy of the
            // date resolver and none of the section's normalisation, so a PDF
            // exported with from/to covered the last 30 days instead of the
            // window on the screen it came from.
            // A PDF leaves the building exactly as a CSV does (owner,
            // 2026-10-01) — one rule for every file a report produces. Since
            // Phase 3A that rule is per page: view of the page the PDF prints
            // (report.page) and that page's export right (report.export):
            // reports.export, or reports.export_supply for Inventory and
            // Procurement.
            $reportPdf = fn (string $page) => ["report.page:{$page}", 'report.export', 'report.business_wide', 'report.window', 'report.snapshot'];
            Route::prefix('reports/pdf')->name('reports.pdf.')->group(function () use ($reportPdf) {
                Route::get('/sales',        [ReportPdfController::class, 'sales'])       ->middleware($reportPdf('sales'))      ->name('sales');
                Route::get('/financial',    [ReportPdfController::class, 'financial'])   ->middleware($reportPdf('financial'))  ->name('financial');
                Route::get('/inventory',    [ReportPdfController::class, 'inventory'])   ->middleware($reportPdf('inventory'))  ->name('inventory');
                Route::get('/procurement',  [ReportPdfController::class, 'procurement']) ->middleware($reportPdf('procurement'))->name('procurement');
                Route::get('/production',   [ReportPdfController::class, 'production'])  ->middleware($reportPdf('production')) ->name('production');
                Route::get('/customers',    [ReportPdfController::class, 'customers'])   ->middleware($reportPdf('customers'))  ->name('customers');
            });

        });

        // ═══ ROLES, PERMISSIONS & LOCALISATION SETUP ════════════════════════
        // Previously this entire block was hardcoded to role:super_admin,
        // which meant the roles.view / roles.edit / settings.* permissions
        // defined in SyncPermissions were dead weight for every role except
        // literal super_admin - including 'admin', which is explicitly
        // granted 'roles.*' and 'settings.*' via wildcard in ROLE_PERMISSIONS
        // but could never actually reach these endpoints. Now genuinely
        // permission-gated so any role (built-in or custom, created via the
        // Roles UI) that holds the matching permission can use it, the same
        // as every other module in the app. Database management stays its
        // own gate on settings.manage_database, which SyncPermissions has
        // always deliberately kept out of wildcard expansion - it must be
        // assigned to a role explicitly, which is exactly what this
        // permission check now enforces (rather than a second, redundant
        // role:super_admin check that made the permission unassignable to
        // anyone else even on purpose).
        Route::middleware(['throttle:admin-api', 'ensure.staff'])->prefix('admin')->group(function () {

            Route::middleware('permission:roles.view,sanctum')->prefix('roles')->group(function () {
                Route::get('/',                  [RoleController::class, 'index']);
                Route::get('/{id}',              [RoleController::class, 'show']);
                Route::get('/{id}/permissions',  [RoleController::class, 'permissions']);

                Route::middleware(['permission:roles.edit,sanctum', 'step.up'])->group(function () {
                    Route::post('/',                 [RoleController::class, 'store']);
                    Route::put('/{id}',              [RoleController::class, 'update']);
                    Route::delete('/{id}',           [RoleController::class, 'destroy']);
                    Route::post('/{id}/permissions', [RoleController::class, 'syncPermissions']);
                    Route::post('/{id}/duplicate',   [RoleController::class, 'duplicate']);
                });
            });

            Route::middleware('permission:roles.view,sanctum')->prefix('permissions')->group(function () {
                Route::get('/',        [PermissionController::class, 'index']);

                Route::middleware(['permission:roles.edit,sanctum', 'step.up'])->group(function () {
                    Route::post('/',       [PermissionController::class, 'store']);
                    Route::put('/{id}',    [PermissionController::class, 'update']);
                    Route::delete('/{id}', [PermissionController::class, 'destroy']);
                    Route::post('/sync',   [PermissionController::class, 'syncAll']);
                });
            });

            // Languages and countries are technical reference data (Phase 2):
            // setup.technical reads and edits them; currencies and payment
            // methods below stay on settings.* alone.
            Route::middleware('permission:settings.view|setup.technical,sanctum')->prefix('languages')->group(function () {
                Route::get('/',                 [LanguageController::class, 'index']);
                Route::get('/{id}',             [LanguageController::class, 'show']);

                Route::middleware('permission:settings.edit|setup.technical,sanctum')->group(function () {
                    Route::post('/',                [LanguageController::class, 'store']);
                    Route::put('/{id}',             [LanguageController::class, 'update']);
                    Route::delete('/{id}',          [LanguageController::class, 'destroy']);
                    Route::put('/{id}/toggle',      [LanguageController::class, 'toggleStatus']);
                    Route::put('/{id}/set-default', [LanguageController::class, 'setDefault']);
                });
            });

            // Phase 3C: the two rates are proposals. Finance proposes a reporting
            // rate (the super admin signs), admin a pricing rate (finance signs);
            // both may read the screen and reach the two rate-writing routes,
            // where the controller sends each rate through its proposal and
            // keeps every other field the super admin's (settings.edit).
            Route::middleware('permission:settings.view|settings.financial_propose|settings.pricing_rate_propose,sanctum')->prefix('currencies-management')->group(function () {
                Route::get('/',                 [CurrencyController::class, 'index']);
                Route::get('/{id}',             [CurrencyController::class, 'show']);

                Route::middleware(['permission:settings.edit|settings.financial_propose|settings.pricing_rate_propose,sanctum', 'step.up'])->group(function () {
                    Route::put('/{id}',             [CurrencyController::class, 'update']);
                    Route::put('/{id}/rates',       [CurrencyController::class, 'updateRates']);
                });

                Route::middleware(['permission:settings.edit,sanctum', 'step.up'])->group(function () {
                    Route::post('/',                [CurrencyController::class, 'store']);
                    Route::delete('/{id}',          [CurrencyController::class, 'destroy']);
                    Route::put('/{id}/toggle',      [CurrencyController::class, 'toggleStatus']);
                    Route::put('/{id}/set-default', [CurrencyController::class, 'setDefault']);
                    Route::post('/sync-rates',      [CurrencyController::class, 'syncRates']);
                });
            });

            Route::middleware('permission:settings.view|setup.technical,sanctum')->prefix('countries')->group(function () {
                Route::get('/',                         [CountryController::class, 'adminIndex']);
                Route::get('/regions',                  [CountryController::class, 'regions']);

                Route::middleware('permission:settings.edit|setup.technical,sanctum')->group(function () {
                    Route::post('/',                        [CountryController::class, 'store']);
                    Route::put('/{code}',                   [CountryController::class, 'update']);
                    Route::put('/{code}/shipping-settings', [CountryController::class, 'updateShippingSettings']);
                    Route::put('/{code}/toggle',            [CountryController::class, 'toggleStatus']);
                });
            });

            // Phase 3C: finance reads payment methods and proposes settlement
            // changes (requires_approval); the controller sends that field
            // through a proposal the super admin signs and keeps every other
            // field the super admin's (settings.edit).
            Route::middleware('permission:settings.view|settings.financial_propose,sanctum')->prefix('payment-methods-management')->group(function () {
                Route::get('/',            [PaymentMethodController::class, 'index']);
                Route::get('/{id}',        [PaymentMethodController::class, 'show']);
                Route::put('/{id}',        [PaymentMethodController::class, 'update'])
                    ->middleware(['permission:settings.edit|settings.financial_propose,sanctum', 'step.up']);

                Route::middleware(['permission:settings.edit,sanctum', 'step.up'])->group(function () {
                    Route::post('/',           [PaymentMethodController::class, 'store']);
                    Route::delete('/{id}',     [PaymentMethodController::class, 'destroy']);
                    Route::put('/{id}/toggle', [PaymentMethodController::class, 'toggleStatus']);
                    Route::put('/{id}/config', [PaymentMethodController::class, 'updateConfig']);
                });
            });

            // ── Database Management (backups, restore, transaction cleanup, full wipe) ──
            // Gated on BOTH role:super_admin and settings.manage_database.
            // DatabaseManagementController's own docblocks assert this
            // module is "super_admin only" and call wipe() "the most
            // dangerous endpoint in the system" - a documented invariant,
            // not just an implementation detail. A permission-only gate
            // would let settings.manage_database (which SyncPermissions
            // deliberately allows assigning to a non-super-admin role) grant
            // full backup/restore/wipe access on its own; backupsRestore()
            // in particular has no password re-check the way wipe() does,
            // so it would rely entirely on this route gate. Keeping both
            // checks: settings.manage_database still has to be explicitly
            // granted (matching SyncPermissions' intent), but only ever
            // takes effect for an account that is also super_admin.
            Route::middleware(['role:super_admin', 'permission:settings.manage_database,sanctum'])->prefix('database')->group(function () {
                Route::get('/stats',              [DatabaseManagementController::class, 'stats']);

                // Transaction clear-by-date
                Route::get('/clearable-tables',   [DatabaseManagementController::class, 'clearableTables']);
                Route::post('/clear-preview',     [DatabaseManagementController::class, 'clearPreview']);
                Route::post('/clear',             [DatabaseManagementController::class, 'clear'])->middleware('step.up');

                // Backups
                Route::get('/backups',                  [DatabaseManagementController::class, 'backupsIndex']);
                Route::post('/backups',                 [DatabaseManagementController::class, 'backupsStore'])->middleware('step.up');
                Route::get('/backups/{id}/download',    [DatabaseManagementController::class, 'backupsDownload'])->middleware('step.up');
                Route::post('/backups/{id}/restore',    [DatabaseManagementController::class, 'backupsRestore'])->middleware('step.up');
                Route::delete('/backups/{id}',          [DatabaseManagementController::class, 'backupsDestroy'])->middleware('step.up');

                // Scheduled backup config
                Route::get('/schedule',           [DatabaseManagementController::class, 'scheduleShow']);
                Route::put('/schedule',           [DatabaseManagementController::class, 'scheduleUpdate'])->middleware('step.up');

                // Backup storage destination config (local / S3-compatible)
                Route::get('/storage-settings',         [DatabaseManagementController::class, 'storageSettingsShow']);
                Route::put('/storage-settings',         [DatabaseManagementController::class, 'storageSettingsUpdate'])->middleware('step.up');
                Route::post('/storage-settings/test',   [DatabaseManagementController::class, 'storageSettingsTest'])->middleware('step.up');

                // Full factory-reset wipe — extremely destructive, guarded in the
                // controller by confirm phrase + password re-auth + mandatory pre-wipe backup.
                Route::post('/wipe',              [DatabaseManagementController::class, 'wipe'])->middleware('step.up');
            });
        });

        // ═══ POS ROUTES (separate from admin prefix - PWA/mobile terminal) ══
        // Previously only role-gated (role:pos_clerk|outlet_manager|admin|
        // super_admin), with none of the granular pos.* permission checks
        // that the equivalent /admin/pos routes above enforce. That meant a
        // pos_clerk - whose default permission set deliberately excludes
        // pos.open_register, pos.close_register, pos.void and
        // pos.cash_management - could still hit every one of those actions
        // through this alternate route set, since only the role name was
        // ever checked. Mirrored to the same per-action gates as /admin/pos.
        Route::middleware(['role:pos_clerk|outlet_manager|admin|super_admin', 'permission:pos.access,sanctum', 'contacts.mask:pos.access'])->prefix('pos')->group(function () {
            Route::get('/products',                 [PosController::class, 'products']);
            Route::get('/products/search',          [PosController::class, 'searchProducts']);
            Route::get('/suggestions',              [PosController::class, 'suggestions']);
            // owner.no_transact on every write that moves a sale, stock or
            // the drawer, mirroring /admin/pos (Phase 1B).
            Route::post('/sales',                   [PosController::class, 'createSale'])
                ->middleware('owner.no_transact');
            Route::post('/sales/{id}/return',       [PosController::class, 'processReturn'])
                ->middleware(['permission:pos.returns,sanctum', 'owner.no_transact']);
            Route::post('/cash-register/open',          [PosController::class, 'openRegister'])
                ->middleware(['permission:pos.open_register,sanctum', 'owner.no_transact']);
            Route::post('/cash-register/close',         [PosController::class, 'closeRegister'])
                ->middleware(['permission:pos.close_register,sanctum', 'owner.no_transact']);
            Route::get('/cash-register/status',         [PosController::class, 'registerStatus']);
            // deposit / withdrawal / adjustment were removed (4D): they named
            // PosController methods that never existed, so every call was a 500,
            // and nothing in the console called them.
        });

        // ═══ TAILOR ROUTES ═══════════════════════════════════════════════════

        // Gated by the PERMISSION the Roles screen advertises, not a hard-coded
        // role list. production.worker sat in the catalogue governing nothing
        // while this list did the real work — so granting it to a custom role
        // changed nothing, which is how permissions rot. admin keeps access via
        // an explicit grant in the catalogue; super_admin via the wildcard.
        // Manager-only: allow a stage to run in parallel with its predecessors.
        // Same URL the order screen calls, but OUTSIDE the floor-worker group:
        // inside it the route also demanded production.worker, which no
        // manager role holds — so only admin (production.*) could ever unlock
        // a stage, and outlet and production managers got a 403.
        Route::post('tailor/tasks/{id}/unlock', [ProductionController::class, 'unlockTask'])
            ->middleware('permission:production.manage_assignees,sanctum');

        Route::middleware(['permission:production.worker,sanctum'])->prefix('tailor')->group(function () {
            Route::get('/tasks',                  [ProductionController::class, 'myTasks']);
            Route::get('/tasks/{id}',             [ProductionController::class, 'taskDetails']);
            Route::get('/tasks/{id}/history',     [ProductionController::class, 'taskHistory']);
            Route::put('/tasks/{id}/status',      [ProductionController::class, 'updateTaskStatus']);
            // Piece progress: "how many have passed through me?" — assignee action.
            Route::post('/tasks/{id}/progress',   [ProductionController::class, 'updateTaskProgress']);
            Route::post('/tasks/{id}/note',       [ProductionController::class, 'addTaskNote']);
        });
    });
});

// ═══ PUBLIC ORDER TRACKING (no auth) ════════════════════════════════════════

Route::get('v1/track/{token}', [\App\Http\Controllers\Api\ShipmentController::class, 'publicTrack'])
    ->middleware('throttle:60,1')
    ->name('order.track');

Route::post('v1/track/{token}/query', [\App\Http\Controllers\Api\ShipmentController::class, 'submitQuery'])
    ->middleware('throttle:10,1');

// Serves a single attachment for the public tracking page (image thumbnails,
// lightbox preview, and the "Download" button). Strictly gated to
// is_public=true inside the controller method - see
// ShipmentController::publicServeAttachment(). Sits under the same
// throttle as the other public tracking routes above, since it's reachable
// by anyone with the tracking link, same as they are.
Route::get('v1/track/{token}/attachments/{attachmentId}', [\App\Http\Controllers\Api\ShipmentController::class, 'publicServeAttachment'])
    ->middleware('throttle:60,1');

Route::get('/track/{token}', function () {
    return response()->file(public_path('index.html'));
})->where('token', '[a-zA-Z0-9\-]+');

// ═══ SPA FALLBACK - serves index.html for /pay/* so React Router handles token
Route::get('/pay/{token}', function () {
    return response()->file(public_path('index.html'));
})->where('token', '[a-zA-Z0-9]+')->middleware('throttle:60,1');

// ═══ PAYMENT WEBHOOKS (no auth) ══════════════════════════════════════════════

Route::prefix('webhooks')->middleware('throttle:webhooks')->group(function () {
    Route::post('/mpesa/callback',      [PaymentController::class, 'mpesaCallback']);
    Route::post('/mpesa/validation',    [PaymentController::class, 'mpesaValidation']);
    Route::post('/mpesa/transaction-result',  [PaymentController::class, 'mpesaTransactionResult']);
    Route::post('/mpesa/transaction-timeout', [PaymentController::class, 'mpesaTransactionTimeout']);
    Route::post('/paystack/webhook',    [PaymentController::class, 'paystackWebhook']);
    Route::post('/flutterwave/webhook', [PaymentController::class, 'flutterwaveWebhook']);
});
