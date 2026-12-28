<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\OrderReturn;
use App\Models\Product;
use App\Models\ProductionOrder;
use App\Models\ProductVariant;
use App\Models\InventoryItem;
use App\Models\InventoryTransaction;
use App\Models\CashRegister;
use App\Support\HtmlSanitizer;
use App\Models\Outlet;
use App\Models\TaxRate;
use App\Models\Payment;
use App\Models\PaymentMethod;
use App\Services\ActivityLogService;
use App\Services\CurrencyPricing;
use App\Services\ProductSerialService;
use App\Services\MtoFulfilment;
use App\Services\OrderTotals;
use App\Services\PosDiscountPolicy;
use App\Services\PosInventoryService;
use App\Services\TaxCalculationService;
use App\Services\Approvals\ApprovalEngine;
use App\Services\Pos\TillReversals;
use App\Services\NotificationService;
use Illuminate\Http\Request;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;

class PosController extends Controller
{
    use \App\Http\Controllers\Api\Concerns\ConstrainsRawQueriesToViewer;

    /**
     * How recently an identical payment (same order, method and amount) counts
     * as a replay of the same submit rather than a second real payment.
     *
     * Sized off the real incident: order #53's triple-submit landed inside 2
     * seconds. 30s is generous enough to absorb a slow network retry, and still
     * far below any plausible human re-key of the same amount on the same order
     * by the same method — that takes a good deal longer than half a minute,
     * and the clerk would see the first payment already listed.
     */
    private const PAYMENT_REPLAY_WINDOW_SECONDS = 30;

    // --- Outlets --------------------------------------------------------------

    public function outlets(Request $request): JsonResponse
    {
        $user = $request->user();

        $query = Outlet::query()->where('is_active', true);

        // Non-admins only see their assigned outlet(s)
        if (!$this->isAdminUser($user)) {
            $assignedIds = $user->outlets()->pluck('outlets.id');
            if ($assignedIds->isEmpty()) {
                return response()->json(['data' => []]);
            }
            $query->whereIn('id', $assignedIds);
        }

        $outlets = $query
            ->select('id', 'name', 'code', 'outlet_type', 'address_line1', 'city', 'phone', 'email', 'country_code', 'is_pickup_location')
            ->orderBy('name')
            ->get()
            ->map(fn ($o) => [
                'id'            => $o->id,
                'name'          => $o->name,
                'code'          => $o->code,
                'address'       => trim("{$o->address_line1}, {$o->city}"),
                'city'          => $o->city,
                'phone'         => $o->phone,
                'currency_code' => $o->country_code === 'USA' ? 'USD' : 'KES',
            ]);

        return response()->json(['data' => $outlets]);
    }

    // --- Products -------------------------------------------------------------

    public function products(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id'   => 'required|exists:outlets,id',
            'category_id' => 'nullable|exists:categories,id',
            'per_page'    => 'nullable|integer|min:10|max:200',
            'currency'    => 'nullable|string|max:10',
        ]);

        $outletId   = (int) $validated['outlet_id'];
        $categoryId = $validated['category_id'] ?? null;
        $perPage    = $validated['per_page'] ?? 60;

        // Validate and resolve the requested price currency.
        $requestedCurrency = strtoupper($validated['currency'] ?? '');
        if ($requestedCurrency) {
            $isActive = DB::table('currencies')
                ->where('code', $requestedCurrency)->where('is_active', true)->exists();
            if (!$isActive || !\App\Support\SellableCurrency::isSellable($requestedCurrency)) $requestedCurrency = '';
        }
        if (!$requestedCurrency) {
            $requestedCurrency = $this->resolveCurrency(Outlet::findOrFail($outletId));
        }

        $this->authoriseOutletAccess($request->user(), $outletId);

        $products = Product::with([
            'category:id,name_en',
            'translations' => fn ($q) => $q->where('language_code', 'en'),
            'images'       => fn ($q) => $q->where('is_primary', true)->orderBy('sort_order'),
            // Product-level prices (used for simple products with no variants)
            'prices'                  => fn ($q) => $q->whereNull('product_variant_id'),
            // Outlet-specific product-level rows (no variant)
            'inventoryItems'          => fn ($q) => $q->where('outlet_id', $outletId)->whereNull('product_variant_id'),
            // Warehouse/global product-level rows as fallback (outlet_id IS NULL)
            'warehouseInventoryItems' => fn ($q) => $q->whereNull('outlet_id')->whereNull('product_variant_id'),
            'variants'     => fn ($q) => $q->where('is_active', true)->with([
                'prices',
                // Outlet-specific variant rows
                'inventoryItems'          => fn ($iq) => $iq->where('outlet_id', $outletId),
                // Warehouse/global variant rows as fallback
                'warehouseInventoryItems' => fn ($iq) => $iq->whereNull('outlet_id'),
            ]),
        ])
            ->where('status', 'active')
            ->when($categoryId, fn ($q) => $q->where('category_id', $categoryId))
            // Only show products stocked at this outlet OR in the global warehouse.
            // A product is considered available for an outlet when it has at least
            // one inventory_items row scoped to that outlet or with outlet_id = NULL.
            ->where(function ($q) use ($outletId) {
                $q->whereHas('inventoryItems', fn ($iq) =>
                        $iq->where('outlet_id', $outletId)
                    )
                  ->orWhereHas('warehouseInventoryItems', fn ($wiq) =>
                        $wiq->whereNull('outlet_id')
                    );
            })
            ->orderBy('sort_order')
            ->paginate($perPage);

        return response()->json([
            'data' => collect($products->items())->map(fn ($p) => $this->transformProduct($p, $outletId, $requestedCurrency)),
            'meta' => [
                'total'        => $products->total(),
                'current_page' => $products->currentPage(),
                'last_page'    => $products->lastPage(),
            ],
        ]);
    }

    public function searchProducts(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'q'         => 'required|string|min:1|max:100',
            'outlet_id' => 'required|exists:outlets,id',
            'currency'  => 'nullable|string|max:10',
        ]);

        $outletId = (int) $validated['outlet_id'];
        $q        = trim($validated['q']);

        $requestedCurrency = strtoupper($validated['currency'] ?? '');
        if ($requestedCurrency) {
            $isActive = DB::table('currencies')
                ->where('code', $requestedCurrency)->where('is_active', true)->exists();
            if (!$isActive || !\App\Support\SellableCurrency::isSellable($requestedCurrency)) $requestedCurrency = '';
        }
        if (!$requestedCurrency) {
            $requestedCurrency = $this->resolveCurrency(Outlet::findOrFail($outletId));
        }

        $this->authoriseOutletAccess($request->user(), $outletId);

        $products = Product::with([
            'category:id,name_en',
            'translations' => fn ($tq) => $tq->where('language_code', 'en'),
            'images'       => fn ($iq) => $iq->where('is_primary', true),
            'prices'                  => fn ($pq) => $pq->whereNull('product_variant_id'),
            'inventoryItems'          => fn ($piq) => $piq->where('outlet_id', $outletId)->whereNull('product_variant_id'),
            'warehouseInventoryItems' => fn ($piq) => $piq->whereNull('outlet_id')->whereNull('product_variant_id'),
            'variants'     => fn ($vq) => $vq->where('is_active', true)->with([
                'prices',
                'inventoryItems'          => fn ($iiq) => $iiq->where('outlet_id', $outletId),
                'warehouseInventoryItems' => fn ($iiq) => $iiq->whereNull('outlet_id'),
            ]),
        ])
            ->where('status', 'active')
            // Only search products stocked at this outlet or the global warehouse
            ->where(function ($q2) use ($outletId) {
                $q2->whereHas('inventoryItems', fn ($iq) =>
                        $iq->where('outlet_id', $outletId)
                    )
                   ->orWhereHas('warehouseInventoryItems', fn ($wiq) =>
                        $wiq->whereNull('outlet_id')
                    );
            })
            ->where(function ($query) use ($q) {
                $query->where('sku', 'ILIKE', "%{$q}%")
                      ->orWhereHas('translations', fn ($tq) =>
                            $tq->where('language_code', 'en')
                               ->where('name', 'ILIKE', "%{$q}%")
                      )
                      ->orWhereHas('variants', fn ($vq) =>
                            $vq->where('sku', 'ILIKE', "%{$q}%")
                      );
            })
            ->limit(30)
            ->get();

        return response()->json([
            'data' => $products->map(fn ($p) => $this->transformProduct($p, $outletId, $requestedCurrency)),
        ]);
    }

    /**
     * GET /pos/suggestions?product_ids[]=1&product_ids[]=2
     *
     * "Usually bought together" chips for the POS cart: given the product ids
     * currently in the cart (the anchors), return up to 4 companion products
     * ranked by attach_rate x avg companion line value — the expected-KES
     * order of asking. Products already in the cart are excluded.
     *
     * Affinities are GLOBAL (MetricEngine::unscoped), deliberately: baskets
     * are thin per outlet, the affinity signal is about the catalogue rather
     * than the till, and the underlying attachRates() result is cached 10
     * minutes so every terminal shares one warm copy. Stock/price for the
     * add-to-cart step still comes from the clerk's own outlet via the
     * normal products/search path.
     *
     * Purely advisory: an empty list is a normal response, never an error the
     * POS should surface.
     */
    public function suggestions(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'product_ids'   => 'required|array|min:1|max:50',
            'product_ids.*' => 'integer',
        ]);

        $inCart = array_map('intval', $validated['product_ids']);
        $attach = \App\Services\Reporting\MetricEngine::unscoped()->attachRates();

        // Best suggestion per companion across all cart anchors, scored by
        // attach_rate x avg_value (expected companion revenue per ask).
        $best = [];
        foreach ($attach['anchors'] as $anchor) {
            if (!in_array((int) $anchor['product_id'], $inCart, true)) {
                continue;
            }
            foreach ($anchor['companions'] as $c) {
                $pid = (int) $c['product_id'];
                if (in_array($pid, $inCart, true)) {
                    continue;
                }
                $score = ($c['attach_rate_pct'] / 100) * $c['avg_value'];
                if (!isset($best[$pid]) || $score > $best[$pid]['score']) {
                    $best[$pid] = [
                        'score'           => $score,
                        'product_id'      => $pid,
                        'name'            => $c['name'],
                        'sku'             => $c['sku'],
                        'attach_rate_pct' => $c['attach_rate_pct'],
                        'avg_value'       => $c['avg_value'],
                        'anchor_name'     => $anchor['name'],
                    ];
                }
            }
        }

        $top = collect($best)->sortByDesc('score')->take(4)->values();

        // Cheap variant-less price hint: the product-level KES price row, when
        // one exists (variant products price at the variant level and simply
        // omit the hint).
        $prices = DB::table('product_prices')
            ->whereIn('product_id', $top->pluck('product_id'))
            ->whereNull('product_variant_id')
            ->where('currency_code', 'KES')
            ->pluck('regular_price', 'product_id');

        return response()->json([
            'suggestions' => $top->map(fn ($s) => [
                'product_id'      => $s['product_id'],
                'name'            => $s['name'],
                'sku'             => $s['sku'],
                'attach_rate_pct' => $s['attach_rate_pct'],
                'avg_value'       => $s['avg_value'],
                'anchor_name'     => $s['anchor_name'],
                'price'           => isset($prices[$s['product_id']])
                    ? (float) $prices[$s['product_id']] : null,
            ])->all(),
        ]);
    }

    // --- Cash Register --------------------------------------------------------

    /**
     * GET /admin/pos/register/status?outlet_id=X
     *
     * USER-SCOPED: each cashier sees only their own open register at the outlet.
     * Two users at the same outlet each get independent register sessions.
     * Returns eod_submitted flag indicating whether the user has done their
     * EoD report today (required before closeRegister is allowed).
     */
    public function registerStatus(Request $request): JsonResponse
    {
        $validated = $request->validate(['outlet_id' => 'required|exists:outlets,id']);
        $outletId  = (int) $validated['outlet_id'];
        $user      = $request->user();

        $this->authoriseOutletAccess($user, $outletId);

        // Only fetch THIS user's register — not any open register on the outlet
        $register = CashRegister::with(['openedBy:id,first_name,last_name', 'closedBy:id,first_name,last_name'])
            ->where('outlet_id', $outletId)
            ->where('opened_by', $user->id)
            ->latest('opened_at')
            ->first();

        $hasOpen = $register && $register->status === 'open';

        // Has she filed the end-of-day report this till needs before closing?
        $eodSubmitted = $hasOpen && \App\Services\Tills\TillGate::reportFiled($register, $user->id);

        // The morning check: a till of hers left open from an earlier day, at
        // any outlet. The POS shows a pop-up she cannot dismiss until it is
        // reported on and counted; sales are refused server-side meanwhile.
        $gateOn = (bool) config('pos.same_day_till_required', true);
        $stale  = $gateOn ? \App\Services\Tills\TillGate::staleTill($user) : null;

        return response()->json([
            // Blind to its operator until finalized (Phase 4B): no expected
            // cash, no variance, no totals that add up to them.
            'register'          => $register ? $this->transformRegister($register, $user) : null,
            'has_open_register' => $hasOpen,
            'eod_submitted'     => $eodSubmitted,
            'same_day_till_required' => $gateOn,
            'stale_till'        => $stale ? array_merge(\App\Services\Tills\TillGate::describe($stale), [
                'eod_submitted' => \App\Services\Tills\TillGate::reportFiled($stale, $user->id),
            ]) : null,
        ]);
    }

    /**
     * POST /admin/pos/register/open
     *
     * USER-SCOPED: one open register per user per outlet.
     * Multiple cashiers can each open their own register at the same outlet.
     * The `user_id` column already exists on cash_registers (confirmed via
     * Schema::getColumnListing) - it just isn't in CashRegister::$fillable
     * yet, so Eloquent has been silently dropping it on every create() call.
     * See the model fix that adds it to $fillable; until that's applied,
     * this column will remain unpopulated even though the migration ran.
     *
     * MIGRATION: create cash_register_eod_reports table:
     *   Schema::create('cash_register_eod_reports', function (Blueprint $table) {
     *       $table->id();
     *       $table->foreignId('register_id')->constrained('cash_registers')->cascadeOnDelete();
     *       $table->foreignId('user_id')->constrained('users')->cascadeOnDelete();
     *       $table->foreignId('outlet_id')->constrained('outlets')->cascadeOnDelete();
     *       $table->date('report_date');
     *       $table->json('order_notes')->nullable();
     *       $table->text('sentiments')->nullable();
     *       $table->timestamp('submitted_at')->nullable();
     *       $table->timestamps();
     *       $table->unique(['register_id', 'user_id', 'report_date']);
     *   });
     */
    public function openRegister(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id'    => 'required|exists:outlets,id',
            'opening_cash' => 'required|numeric|min:0',
            'notes'        => 'nullable|string|max:500',
            // Floats in other currencies the drawer starts with, {code: amount}
            // (Step 2). Each must be a currency the books can state in shillings.
            'opening_floats'   => 'nullable|array',
            'opening_floats.*' => 'numeric|min:0',
        ]);

        $outletId = (int) $validated['outlet_id'];
        $user     = $request->user();

        $this->authoriseOutletAccess($user, $outletId);

        $outlet = Outlet::findOrFail($outletId);

        foreach (array_keys($validated['opening_floats'] ?? []) as $code) {
            \App\Support\SellableCurrency::assert((string) $code, "opening_floats.{$code}");
        }

        DB::beginTransaction();
        try {
            // One open till per person, across every outlet (Phase 4B). The
            // user row is locked so two simultaneous opens cannot both pass the
            // check — a lock on her registers locks nothing when she has none.
            \App\Models\User::whereKey($user->id)->lockForUpdate()->first();

            $existing = CashRegister::where('opened_by', $user->id)
                ->where('status', 'open')
                ->with('outlet:id,name')
                ->first();

            if ($existing) {
                DB::rollBack();
                return response()->json([
                    'message' => (int) $existing->outlet_id === $outletId
                        ? 'You already have an open cash register for this outlet.'
                        : 'You already have an open till at ' . ($existing->outlet?->name ?? 'another outlet')
                          . '. Count and close it before opening another.',
                ], 422);
            }

            // The float is typed blind: the opener counts what is in the drawer
            // and is never shown the last count. Any difference from it is
            // logged on this till; the previous till is never touched.
            $float = app(\App\Services\Tills\TillService::class)
                ->compareFloat($outletId, (float) $validated['opening_cash']);

            $userName     = trim("{$user->first_name} {$user->last_name}") ?: $user->email;
            $registerName = $outlet->name . ' – ' . $userName . ' – ' . now()->format('d M Y');

            $register = CashRegister::create([
                'outlet_id'         => $outletId,
                'user_id'           => $user->id,   // the operator (fillable since Phase 4B; was silently dropped before)
                'register_name'     => $registerName,
                'opened_by'         => $user->id,
                'opening_balance'   => $validated['opening_cash'],
                'expected_cash'     => $validated['opening_cash'],
                'currency_code'     => $this->resolveCurrency($outlet),
                'status'            => 'open',
                'opening_notes'     => $validated['notes'] ?? null,
                'opened_at'         => now(),
                'closing_balance'   => 0,
                'actual_cash'       => 0,
                'total_sales'       => 0,
                'total_cash_sales'  => 0,
                'total_card_sales'  => 0,
                'total_mpesa_sales' => 0,
                'total_refunds'     => 0,
                'transaction_count' => 0,
                'lifecycle_version'       => CashRegister::LIFECYCLE_VERSION,
                'previous_register_id'    => $float['previous_register_id'],
                'float_vs_previous_close' => $float['float_vs_previous_close'],
            ]);

            // One balance row per currency (Step 2): the till's own from the
            // float above, plus any foreign float typed with it.
            app(\App\Services\Tills\TillDrawer::class)->open($register, $validated['opening_floats'] ?? []);

            DB::commit();

            if ($float['float_vs_previous_close'] !== null && abs($float['float_vs_previous_close']) >= 0.005) {
                ActivityLogService::log('till_float_difference', $register, [
                    'register_id'          => $register->id,
                    'outlet_id'            => $outletId,
                    'opening_float'        => (float) $validated['opening_cash'],
                    'previous_register_id' => $float['previous_register_id'],
                    'previous_close'       => $float['previous_close'],
                    'difference'           => $float['float_vs_previous_close'],
                ], "Till #{$register->id} opened with a float that differs from the last count", $user);
            }

            try {
                ActivityLogService::log('register_opened', null, [
                    'register_id'   => $register->id,
                    'register_name' => $registerName,
                    'outlet_id'     => $outletId,
                    'outlet_name'   => $outlet->name,
                    'user_id'       => $user->id,
                    'user_name'     => $userName,
                    'opening_cash'  => $validated['opening_cash'],
                    'currency'      => $register->currency_code,
                ]);
            } catch (\Exception) {}

            return response()->json([
                'message'  => 'Cash register opened successfully.',
                'register' => $this->transformRegister($register->load('openedBy'), $user),
            ], 201);

        } catch (\Throwable $e) {
            DB::rollBack();
            Log::error('POS open register failed', ['error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to open register.'], 500);
        }
    }

    /**
     * POST /admin/pos/register/close
     *
     * Step one of a two-step close (Phase 4B): the operator submits a BLIND
     * count of her drawer. The till moves to `counted` — it takes no more
     * sales — and the server works out what it should hold from the drawer's
     * own ledger and freezes that beside her count. She is told neither: no
     * expected cash, no variance, not even the totals that add up to them.
     * An outlet manager (never her) verifies and finalizes it next
     * (TillController::finalize).
     *
     * Registers opened before the lifecycle existed close through exactly
     * this path; they are not forced closed or rewritten.
     *
     * GUARD: requires the till's EoD report first (422 requires_eod:true) —
     * dated its trading day or later (TillGate::reportFiled).
     */
    public function closeRegister(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id'            => 'required|exists:outlets,id',
            'closing_cash'         => 'required|numeric|min:0',
            'notes'                => 'nullable|string|max:500',
            // Optional physical denomination count: { "1000": 3, "500": 2, ... }
            // (note value => quantity). When present it IS the counted cash.
            'denomination_count'   => 'nullable|array',
            'denomination_count.*' => 'integer|min:0',
            // The other currencies the drawer holds (Step 2), each counted
            // apart: [{currency_code, counted_cash, denomination_count?}].
            'counts'                        => 'nullable|array',
            'counts.*.currency_code'        => 'required|string|size:3',
            'counts.*.counted_cash'         => 'required|numeric|min:0',
            'counts.*.denomination_count'   => 'nullable|array',
            'counts.*.denomination_count.*' => 'integer|min:0',
        ]);

        $outletId = (int) $validated['outlet_id'];
        $user     = $request->user();

        $this->authoriseOutletAccess($user, $outletId);

        // Fetch THIS user's open register
        $register = CashRegister::where('outlet_id', $outletId)
            ->where('opened_by', $user->id)
            ->where('status', 'open')
            ->latest('opened_at')
            ->firstOrFail();

        // Guard: EoD report must be submitted before closing — for a till left
        // open overnight, the report for the day it was opened is what counts.
        if (!\App\Services\Tills\TillGate::reportFiled($register, $user->id)) {
            return response()->json([
                'message'      => 'Please submit your End of Day report before closing the register.',
                'requires_eod' => true,
            ], 422);
        }

        // If a denomination breakdown was supplied it IS the physical count —
        // derive the counted cash from it so the two can't silently disagree.
        $denominations = $validated['denomination_count'] ?? null;
        $countedCash   = $denominations
            ? (float) array_sum(array_map(
                fn ($denom, $qty) => (float) $denom * (int) $qty,
                array_keys($denominations),
                array_values($denominations),
            ))
            : (float) $validated['closing_cash'];

        // A foreign count by denomination is that count, as for the home currency.
        $counts = array_map(function (array $c) {
            $d = $c['denomination_count'] ?? null;
            if ($d) {
                $c['counted_cash'] = (float) array_sum(array_map(
                    fn ($denom, $qty) => (float) $denom * (int) $qty, array_keys($d), array_values($d),
                ));
            }

            return $c;
        }, $validated['counts'] ?? []);

        $counted = app(\App\Services\Tills\TillService::class)->submitCount(
            $register, $user, round($countedCash, 2), $denominations, $validated['notes'] ?? null, $counts,
        );

        try {
            // Kept for the existing activity feed. The figures are for the
            // audit trail (super_admin only), never for the operator.
            ActivityLogService::log('register_closed', null, [
                'register_id'       => $counted->id,
                'register_name'     => $counted->register_name,
                'outlet_id'         => $outletId,
                'opening_balance'   => $counted->opening_balance,
                'closing_balance'   => $countedCash,
                'expected_cash'     => $counted->expected_cash_at_count,
                'variance'          => $counted->variance,
                'total_sales'       => $counted->total_sales,
                'transaction_count' => $counted->transaction_count,
                'stage'             => 'counted',
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message'  => 'Count submitted. Your outlet manager will verify it and finalize the till.',
            'register' => $this->transformRegister($counted->fresh(['openedBy', 'closedBy']), $user),
        ]);
    }

    public function registerHistory(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id' => 'required|exists:outlets,id',
            'per_page'  => 'nullable|integer|min:5|max:50',
        ]);

        // Same outlet guard as every other till action: without it any
        // cashier could page through every shop's sessions by outlet_id.
        $this->authoriseOutletAccess($request->user(), (int) $validated['outlet_id']);

        // Phase 4B: the same visibility as the tills list — a clerk sees her
        // own tills (last 7 days, plus any still unfinished), an outlet manager
        // the outlet's, finance and admin everything — and each row blind to
        // its own operator until it is finalized. This used to return the raw
        // rows, counted cash and variance included, to anyone at the outlet.
        $viewer   = $request->user();
        $sessions = \App\Services\Tills\TillVisibility::scope(CashRegister::query(), $viewer)
            ->with(['openedBy:id,first_name,last_name', 'closedBy:id,first_name,last_name'])
            ->where('outlet_id', $validated['outlet_id'])
            ->latest('opened_at')
            ->paginate($validated['per_page'] ?? 15);

        $sessions->setCollection(
            $sessions->getCollection()->map(fn (CashRegister $r) => $this->transformRegister($r, $viewer)),
        );

        return response()->json($sessions);
    }

    // --- Sales ----------------------------------------------------------------

    /**
     * Has this exact submit already created an order?
     *
     * Sales dedupe on an EXACT client key, never on content. recordPosPay can use
     * a short same-order/method/amount window because a second identical payment
     * on one order within seconds cannot be real. Creating a SALE is the opposite:
     * two identical sales are routine — it is a queue, the next customer buying
     * the same item at the same till moments later. Any content-based guess would
     * eventually swallow a real sale, and the risks are not symmetric: a duplicate
     * order is visible and fixable, a swallowed one is lost revenue and a customer
     * who paid for nothing. So: same key = same attempt; a real second sale brings
     * a new key and is never touched.
     *
     * The payoff is bigger than blocking double-taps. Today a network timeout
     * leaves the cashier guessing whether the sale landed, so they tap again and
     * manufacture the duplicate. With a key, retrying is safe by construction and
     * returns the original receipt.
     */
    private function findReplayedOrder(?string $clientRequestId): ?Order
    {
        if (!$clientRequestId) {
            return null;
        }

        return Order::withoutViewerScope()->where('client_request_id', $clientRequestId)->first();
    }

    /**
     * The phone rule for a sale: a newly typed phone must be a real number
     * (App\Rules\CustomerPhone); the attached customer's own phone and, on an
     * edit, the order's current phone may be resent as they are — so a sale to
     * a customer whose record holds a legacy note is never blocked.
     */
    /**
     * Phase 4A: a cashier is served the attached customer's phone and email
     * MASKED (07••••1853) when their role is, and the till sends back what it holds. Swap a mask
     * for the value on file — the chosen customer's, else the order's — so
     * the sale records the real number and is never refused for bullets
     * (CustomerContacts::restoreMasked).
     */
    private function restoreMaskedContacts(Request $request, ?Order $order = null): void
    {
        $customerId = (int) $request->input('customer_id');
        $customer   = $customerId > 0 ? \App\Models\Customer::find($customerId) : null;

        \App\Support\CustomerContacts::restoreMasked($request, [
            'customer_phone' => $customer?->phone ?? $order?->customer_phone,
            'customer_email' => $customer?->email ?? $order?->customer_email,
        ]);
    }

    private function customerPhoneRule(Request $request, ?string $orderPhone = null): \App\Rules\CustomerPhone
    {
        $customerId = (int) $request->input('customer_id');

        return new \App\Rules\CustomerPhone(array_filter([
            $customerId > 0 ? \App\Models\Customer::whereKey($customerId)->value('phone') : null,
            $orderPhone,
        ]));
    }

    public function createSale(Request $request): JsonResponse
    {
        $this->restoreMaskedContacts($request);
        $validated = $request->validate([
            // Idempotency key: same key = this attempt arriving again. See
            // findReplayedOrder() for why sales cannot use a content heuristic.
            'client_request_id'      => 'nullable|string|max:64',
            'outlet_id'              => 'required|exists:outlets,id',
            'customer_id'            => 'nullable|exists:customers,id',
            'customer_first_name'    => 'nullable|string|max:255',
            'customer_last_name'     => 'nullable|string|max:255',
            'customer_phone'         => ['nullable', 'string', 'max:30', $this->customerPhoneRule($request)],
            'customer_email'         => 'nullable|email|max:255',
            // New customer creation (id === -1 on frontend)
            'new_customer'                     => 'nullable|array',
            'new_customer.first_name'          => 'required_with:new_customer|string|max:100',
            'new_customer.last_name'           => 'nullable|string|max:100',
            'new_customer.phone'               => ['required_with:new_customer', 'string', 'max:30', new \App\Rules\CustomerPhone()],
            'new_customer.email'               => 'nullable|email|max:255',
            // The organisation a walk-in buys for — a parish, a school, a bank.
            // Without it, staff put "Cooperative Bank of Kenya" in the phone
            // field (2026-09-25), which breaks the matching every channel does
            // on phone number.
            'new_customer.company'             => 'nullable|string|max:255',
            // Country drives currency for international POS orders
            'customer_country_code'            => 'nullable|string|size:2',
            // The customer's choice of currency abroad (USD, rand, …) and, for KES abroad, why.
            'currency_code'                        => 'nullable|string|size:3',
            'currency_reason'                      => 'nullable|string|max:300',
            'items'                  => 'required|array|min:1',
            'items.*.variant_id'     => 'nullable|exists:product_variants,id',
            'items.*.product_id'     => 'nullable|exists:products,id',
            'items.*.quantity'       => 'required|integer|min:1',
            'items.*.unit_price'     => 'required|numeric|min:0',
            'items.*.price_currency' => 'nullable|string|size:3',
            'items.*.discount_type'  => 'nullable|in:none,flat,percent',
            'items.*.discount_value' => 'nullable|numeric|min:0',
            'cart_discount_type'     => 'nullable|in:none,flat,percent',
            'cart_discount_value'    => 'nullable|numeric|min:0',
            'shipping_amount'        => 'nullable|numeric|min:0',
            'shipping_method_id'     => 'nullable|exists:shipping_methods,id',
            // Single-payment fields (backwards compatible)
            'payment_method'         => 'nullable|in:cash,card,mpesa,bank_transfer,other',
            'payment_reference'      => 'nullable|string|max:100',
            'cash_received'          => 'nullable|numeric|min:0',
            // Split / partial payments array (takes precedence)
            'payments'               => 'nullable|array|min:1',
            'payments.*.method'      => 'required_with:payments|in:cash,card,mpesa,bank_transfer,other',
            'payments.*.amount'      => 'required_with:payments|numeric|min:0.01',
            'payments.*.reference'   => 'nullable|string|max:100',
            'payments.*.cash_received' => 'nullable|numeric|min:0',
            // Deposit mode
            'is_deposit'             => 'nullable|boolean',
            'deposit_amount'         => 'nullable|numeric|min:0.01',
            'notes'                  => 'nullable|string|max:1000',
            'tax_rate_id'            => 'nullable|exists:tax_rates,id',
            // Production items
            'production_items'                        => 'nullable|array',
            'production_items.*.variant_id'           => 'nullable|exists:product_variants,id',
            'production_items.*.product_id'           => 'required_with:production_items|exists:products,id',
            'production_items.*.quantity'             => 'required_with:production_items|integer|min:1',
            'production_items.*.production_notes'     => 'nullable|string|max:1000',
            // Immediate-sale legacy flow does not create a measurement snapshot.
            // Refuse profile-aware lines instead of silently discarding the sheet.
            'production_items.*.measurement_profile' => 'prohibited',
            'production_items.*.measurement_profile_version' => 'prohibited',
        ]);

        $user     = $request->user();
        $outletId = (int) $validated['outlet_id'];

        $this->authoriseOutletAccess($user, $outletId);

        // Fast path for the ordinary double-tap, where the first submit has already
        // finished: hand back the sale it made instead of ringing the cart up twice.
        // Placed after the outlet check so a replay is still access-controlled, and
        // before any work so it costs one indexed read. The harder case — both
        // submits still in flight — is caught by the unique index at the bottom.
        if ($replay = $this->findReplayedOrder($validated['client_request_id'] ?? null)) {
            return response()->json([
                'message'           => 'Sale already completed.',
                'order'             => $this->transformSaleOrder($replay->load('items')),
                'change'            => 0,
                'production_orders' => [],
                'replay'            => true,
            ], 200);
        }

        // The morning check: today's till, open, whatever the tender. After the
        // replay path, so a double-tap of a sale made yesterday still answers.
        if ($refusal = \App\Services\Tills\TillGate::refusal($user, $outletId)) {
            return $refusal;
        }

        // Resolve payment list - normalise single-method and split-payments array
        $paymentsInput = $validated['payments'] ?? null;
        if (!$paymentsInput) {
            // Backwards compatible single-payment
            $method = $validated['payment_method'] ?? 'cash';
            $paymentsInput = [[
                'method'        => $method,
                'amount'        => null, // will be filled with totalAmount after calculation
                'reference'     => $validated['payment_reference'] ?? null,
                'cash_received' => $validated['cash_received'] ?? null,
            ]];
        }

        // Load payment method types once so we can treat any method whose type is
        // 'cash' identically to the built-in 'cash' code throughout this request,
        // and so we can apply each method's per-method approval policy.
        $inputMethodCodes  = collect($paymentsInput)->pluck('method')->filter()->unique()->toArray();
        $pmMethodRowsSale  = DB::table('payment_methods')
            ->whereIn('code', $inputMethodCodes)
            ->get(['code', 'type', 'requires_approval'])
            ->keyBy('code');
        $pmMethodTypesSale = $pmMethodRowsSale->map(fn ($r) => $r->type);   // ['cash' => 'cash', …]

        // Helper: true for the built-in 'cash' code AND any custom method typed as 'cash'
        $isCashTypeSale = fn (string $code): bool =>
            $code === 'cash' || ($pmMethodTypesSale->get($code) === 'cash');

        // Helper: whether a tender must be held for admin approval (cheque, bank
        // transfer, Western Union, MoneyGram…). Cash / I&M / M-Pesa / card settle
        // instantly. Same policy source as recordPosPay and addPayment.
        $needsApprovalSale = function (string $code) use ($pmMethodRowsSale): bool {
            $row = $pmMethodRowsSale->get($code);
            return PaymentMethod::deriveRequiresApproval($code, $row?->type, $row?->requires_approval);
        };
        // A tender that requires approval is not settled money yet — it must not
        // inflate the register or the order's paid total until an admin approves.
        $settledPayments   = collect($paymentsInput)->reject(fn ($p) => $needsApprovalSale($p['method'] ?? ''));
        $hasPendingTender  = collect($paymentsInput)->contains(fn ($p) => $needsApprovalSale($p['method'] ?? ''));
        $settledTotal      = round((float) $settledPayments->sum(fn ($p) => (float) $p['amount']), 2);

        // If any payment is cash (by code or type), THIS USER's register must be open
        // Look up THIS user's open register. A cash sale requires one; a non-cash
        // sale still posts to it when open, so card/mpesa totals and the
        // transaction count are captured (they were dropped when no cash present).
        $hasCash = collect($paymentsInput)->contains(fn ($p) => $isCashTypeSale($p['method'] ?? ''));
        $register = CashRegister::where('outlet_id', $outletId)
            ->where('opened_by', $user->id)
            ->where('status', 'open')
            ->latest('opened_at')
            ->first();
        if ($hasCash && !$register) {
            return response()->json(['message' => 'Cash register is not open. Please open your register first.'], 422);
        }

        $outlet       = Outlet::findOrFail($outletId);

        // ── Currency / international resolution ────────────────────────────────
        // The one rule for a customer's country (SellableCurrency::forCustomer,
        // owner 2026-10-29): Kenya → KES, a sellable own currency → that, else
        // USD. Without a country the sale is the outlet's.
        $customerCountryCode = strtoupper($validated['customer_country_code'] ?? '');
        $isInternational     = \App\Support\SellableCurrency::isForeign($customerCountryCode);
        $currencyCode = $customerCountryCode !== ''
            ? \App\Support\SellableCurrency::forCustomer($customerCountryCode)
            : $this->resolveCurrency($outlet);

        // The customer's own choice (owner, 2026-10-29): "when someone says USD
        // we quote in USD; when someone says rands, in rands".
        $currencyAsked = \App\Support\SellableCurrency::chosen($validated['currency_code'] ?? null, $customerCountryCode, $validated['currency_reason'] ?? null, 'currency_reason');
        if ($currencyAsked !== null) {
            $currencyCode = $currencyAsked;
        }

        if ($refusal = $this->refuseLinesPricedInAnotherCurrency($validated, $currencyCode, $outlet)) {
            return $refusal;
        }

        // Phase 2 — tax mode from global setting; per-item rates resolved by TaxCalculationService
        $taxInclusive = TaxCalculationService::isTaxInclusive();

        DB::beginTransaction();
        try {
            // -- 1. Stock check & per-item totals ------------------------------
            $itemsData    = [];
            $itemSubtotal = 0;
            // Everything taken off this sale, measured together (owner's 5%).
            $tally        = \App\Support\DiscountRule::tally();

            foreach ($validated['items'] as $idx => $item) {
                // Resolve variant/product — variant_id is null for simple products.
                $variantId    = $item['variant_id'] ?? null;
                $variantModel = $variantId ? ProductVariant::find($variantId) : null;
                $productId    = $variantModel?->product_id ?? (int)($item['product_id'] ?? 0);
                $candidateRows = [];

                if ($variantId) {
                    // 1. Outlet-specific variant row
                    $row = InventoryItem::where('outlet_id', $outletId)
                        ->where('product_variant_id', $variantId)
                        ->lockForUpdate()->first();
                    if ($row) $candidateRows[] = $row;
                }

                if ($productId) {
                    // 2. Outlet-specific product-level row
                    $row = InventoryItem::where('outlet_id', $outletId)
                        ->where('product_id', $productId)
                        ->whereNull('product_variant_id')
                        ->lockForUpdate()->first();
                    if ($row) $candidateRows[] = $row;

                    if ($variantId) {
                        // 3. Warehouse variant row (outlet_id IS NULL)
                        $row = InventoryItem::whereNull('outlet_id')
                            ->where('product_variant_id', $variantId)
                            ->lockForUpdate()->first();
                        if ($row) $candidateRows[] = $row;
                    }

                    // 4. Warehouse product-level row
                    $row = InventoryItem::whereNull('outlet_id')
                        ->where('product_id', $productId)
                        ->whereNull('product_variant_id')
                        ->lockForUpdate()->first();
                    if ($row) $candidateRows[] = $row;
                }

                $inventory = collect($candidateRows)
                    ->sortByDesc(fn ($i) => $i->quantity_available)
                    ->first();

                $available = $inventory ? $inventory->quantity_available : 0;

                if (!$inventory || $available < $item['quantity']) {
                    DB::rollBack();
                    $name = $variantModel?->product?->translations->first()?->name
                         ?? ($productId ? Product::with('translations')->find($productId)?->translations->first()?->name : null)
                         ?? "Product #{$productId}";
                    return response()->json([
                        'message' => "Insufficient stock for \"{$name}\". Available: {$available}.",
                    ], 422);
                }

                // A price keeps its cents (CustomerMoney::price).
                $item['unit_price'] = \App\Support\CustomerMoney::price((float) $item['unit_price']);
                $lineBase     = $item['unit_price'] * $item['quantity'];
                $discType     = $item['discount_type'] ?? 'none';
                $discVal      = (float) ($item['discount_value'] ?? 0);
                $lineDiscount = OrderTotals::resolveDiscount($discType, $discVal, $lineBase);
                // pos.discount is checked here, against the RESOLVED amount, so
                // a flat discount cannot walk around the percentage ceiling.
                PosDiscountPolicy::assertAllowed(auth()->user(), $lineDiscount, $lineBase, "items.{$idx}.discount_value");
                // A price typed under the catalogue is a discount too, and
                // counts toward the same 5% (App\Support\DiscountRule) — on
                // the line, and in the order's total below.
                $catUnit = \App\Support\DiscountRule::catalogueUnit($productId ?: null, $variantId, $currencyCode);
                \App\Support\DiscountRule::assertLineWithin(
                    auth()->user(), (float) $item['unit_price'], (int) $item['quantity'], $lineDiscount,
                    $catUnit, "items.{$idx}.unit_price", "items.{$idx}.discount_value",
                );
                [$given, $givenBase, $short] = \App\Support\DiscountRule::lineGiven((float) $item['unit_price'], (int) $item['quantity'], $lineDiscount, $catUnit);
                $tally->line($given, $givenBase, $short ? "items.{$idx}.unit_price" : "items.{$idx}.discount_value");
                // Checked above at its exact figure; billed as a whole unit.
                $lineDiscount  = \App\Support\CustomerMoney::whole($lineDiscount);
                $lineSubtotal  = $lineBase - $lineDiscount;
                $itemSubtotal += $lineSubtotal;

                // Phase 2 — per-product tax via TaxCalculationService
                $taxCalcLine = TaxCalculationService::calculateLine(
                    $item['unit_price'],
                    $item['quantity'],
                    $productId,
                    $taxInclusive
                );
                $lineTaxAmount = $taxCalcLine['tax_amount'];
                if (!$taxInclusive) {
                    $lineSubtotalForOrder = $lineSubtotal + round($lineTaxAmount, 2);
                } else {
                    $lineSubtotalForOrder = $lineSubtotal;
                }

                // Fetch product name for the order item snapshot
                $variant = $variantModel ? $variantModel->load('product.translations') : null;
                $productName = $variant?->product?->translations->firstWhere('language_code', 'en')?->name
                            ?? $variant?->product?->translations->first()?->name
                            ?? ($productId ? Product::with('translations')->find($productId)?->translations->firstWhere('language_code', 'en')?->name : null)
                            ?? 'Unknown';

                $itemsData[] = [
                    'variant'            => $variant,
                    'product_name'       => $productName,
                    'variant_id'         => $variantId,
                    'product_id'         => $productId,
                    'quantity'           => $item['quantity'],
                    'unit_price'         => $item['unit_price'],
                    'discount_type'      => $discType,
                    'discount_value'     => $discVal,
                    'discount_amount'    => round($lineDiscount, 2),
                    'tax_amount'         => round($lineTaxAmount, 2),
                    'total_price'        => round($lineSubtotalForOrder, 2),
                    'inventory'          => $inventory,
                ];
            }

            // -- 2. Cart-level discount & totals -------------------------------
            $cartDiscType = $validated['cart_discount_type'] ?? 'none';
            $cartDiscVal  = (float) ($validated['cart_discount_value'] ?? 0);
            $cartDiscount = OrderTotals::resolveDiscount($cartDiscType, $cartDiscVal, $itemSubtotal);

            PosDiscountPolicy::assertAllowed(auth()->user(), $cartDiscount, $itemSubtotal, 'cart_discount_value');
            // The lines and the cart together: at most 5% of the sale's gross.
            $tally->amount($cartDiscount, 'cart_discount_value')->assert(auth()->user());
            // Checked above at its exact figure; billed as a whole unit.
            $cartDiscount = \App\Support\CustomerMoney::whole($cartDiscount);

            // Phase 2 — total tax is sum of per-line taxes already calculated above.
            // This is the goods total, derived BEFORE the shipping charge is read,
            // because it is what the tender is sized against a few lines down.
            $rawTax      = collect($itemsData)->sum('tax_amount');
            $totalAmount = OrderTotals::fromParts(
                $itemSubtotal, $rawTax, $taxInclusive, $cartDiscount,
            )->total;

            // Fill in amount for single-payment backwards-compat
            if (count($paymentsInput) === 1 && $paymentsInput[0]['amount'] === null) {
                $paymentsInput[0]['amount'] = $totalAmount;
            }

            // Validate total payments >= total (allow rounding +/-0.01)
            // In deposit mode, only the deposit amount needs to be covered.
            $isDeposit       = !empty($validated['is_deposit']);
            $depositAmt      = $isDeposit ? round((float) ($validated['deposit_amount'] ?? 0), 2) : null;
            $shippingAmt     = $this->shippingFeeFor($validated, $currencyCode, (float) $totalAmount);
            $requiredPayment = $isDeposit ? $depositAmt : ($totalAmount + $shippingAmt);
            $totalPayments   = collect($paymentsInput)->sum('amount');

            if ($totalPayments < $requiredPayment - 0.01) {
                DB::rollBack();
                return response()->json([
                    'message' => $isDeposit
                        ? "Payment ({$totalPayments}) does not cover the deposit amount ({$depositAmt})."
                        : "Total payments ({$totalPayments}) do not cover the order total ({$requiredPayment}).",
                ], 422);
            }

            // Validate individual cash payments
            foreach ($paymentsInput as $pmt) {
                if ($pmt['method'] === 'cash') {
                    $cashAmt      = (float) $pmt['amount'];
                    $cashReceived = (float) ($pmt['cash_received'] ?? 0);
                    if ($cashReceived < $cashAmt) {
                        DB::rollBack();
                        return response()->json([
                            'message' => "Cash received ({$cashReceived}) is less than cash payment amount ({$cashAmt}).",
                        ], 422);
                    }
                }
            }

            // -- 3. Order number -----------------------------------------------
            $prefix      = 'POS-' . date('ymd') . '-';
            $orderNumber = $this->generateUniqueOrderNumber($prefix);

            // -- 4. Create order -----------------------------------------------
            // Resolve user_id from an attached known customer
            $customerId   = $validated['customer_id'] ?? null;
            $linkedUserId = null;
            if ($customerId) {
                $customerRecord = \App\Models\Customer::find($customerId);
                $linkedUserId   = $customerRecord?->user_id ?? null;
            }

            // Create new customer record if the frontend sent new_customer data (id === -1)
            if (!$customerId && !empty($validated['new_customer'])) {
                $nc = $validated['new_customer'];
                $newCustomer = \App\Models\Customer::create([
                    'first_name' => $nc['first_name'],
                    'last_name'  => $nc['last_name'] ?? '',   // Customer model's creating() guard also defends against null here - belt-and-suspenders
                    'phone'      => $nc['phone'],
                    'email'      => $nc['email'] ?? null,
                    'company'    => $nc['company'] ?? null,
                    'created_by' => $user->id,
                ]);
                $customerId = $newCustomer->id;
                // Populate customer name fields from the new record if not already set
                $validated['customer_first_name'] = $validated['customer_first_name'] ?? $nc['first_name'];
                $validated['customer_last_name']  = $validated['customer_last_name']  ?? ($nc['last_name'] ?? null);
                $validated['customer_phone']      = $validated['customer_phone']      ?? $nc['phone'];
                $validated['customer_email']      = $validated['customer_email']      ?? ($nc['email'] ?? null);
            }

            $shippingAmt  = $this->shippingFeeFor($validated, $currencyCode, (float) $totalAmount);
            $isDeposit    = !empty($validated['is_deposit']);
            $depositAmt   = $isDeposit ? round((float) ($validated['deposit_amount'] ?? 0), 2) : null;

            // Only settled tenders count toward the paid status. A tender awaiting
            // approval (cheque, bank transfer, Western Union, MoneyGram) is not
            // money yet, so it leaves the order on hold until an admin approves it.
            // In deposit mode the payment status is 'deposit' regardless of amount.
            $paymentStatus = $isDeposit
                ? 'deposit'
                : ($settledTotal >= $totalAmount + $shippingAmt - 0.01
                    ? 'paid'
                    : ($settledTotal > 0.01 ? 'partial' : 'pending_approval'));

            $order = Order::create([
                'order_number'         => $orderNumber,
                'client_request_id'    => $validated['client_request_id'] ?? null,
                'outlet_id'            => $outletId,
                'user_id'              => $linkedUserId,
                'order_type'           => 'pos',
                'sales_bucket'          => 'till',
                'source_channel'        => 'walk_in',
                // POS instant cash/card/mpesa: payment is confirmed but goods
                // still need to be packed/handed over. Use 'confirmed' so staff
                // can set 'completed' after handover. Deposit or a tender pending
                // approval keeps the order in 'processing' (on hold).
                'status'               => ($isDeposit || $hasPendingTender) ? 'processing' : 'confirmed',
                'payment_status'       => $paymentStatus,
                'currency_code'        => $currencyCode,
                'customer_country_code' => $customerCountryCode ?: null,
                'is_international'     => $isInternational,
                ...OrderTotals::fromParts(
                    $itemSubtotal, $rawTax, $taxInclusive, $cartDiscount, $shippingAmt,
                )->columns(),
                // FIX 2: persist raw cart discount type + value for lossless restore
                'cart_discount_type'   => $cartDiscType,
                'cart_discount_value'  => $cartDiscVal,
                // FIX 3: persist customer FK so restore can re-link the record
                'customer_id'          => $customerId,
                'customer_first_name'  => $validated['customer_first_name'] ?? null,
                'customer_last_name'   => $validated['customer_last_name']  ?? null,
                'customer_phone'       => $validated['customer_phone']       ?? null,
                'customer_email'       => $validated['customer_email']       ?? null,
                'deposit_amount'       => $depositAmt,
                'payment_method'       => $validated['payment_method'],
                'notes'                => $validated['notes'] ?? null,
                'completed_at'         => null,  // set explicitly by staff, not by payment
                'created_by'           => $user->id,
            ]);

            if ($currencyAsked !== null) {
                \App\Services\OrderCurrencySwitch::recordChoice($order, $currencyAsked, $customerCountryCode,
                    \App\Support\SellableCurrency::forCustomer($customerCountryCode), $validated['currency_reason'] ?? null, $user ?? $request->user());
            }

            // -- 5. Order items + inventory deductions -------------------------
            foreach ($itemsData as $item) {
                OrderItem::create([
                    'order_id'           => $order->id,
                    'product_id'         => $item['product_id'] ?: ($item['variant']?->product_id),
                    'product_variant_id' => $item['variant_id'],
                    'product_name'       => $item['product_name'],
                    'variant_name'       => $item['variant']?->variant_name,
                    'sku'                => $item['variant']?->sku ?? ($item['product_id'] ? Product::find($item['product_id'])?->sku : null),
                    'quantity'           => $item['quantity'],
                    'unit_price'         => $item['unit_price'],
                    // COGS: snapshot per-unit cost (KES) at time of sale.
                    ...app(\App\Services\CostResolver::class)->columns(
                        $item['product_id'] ?: ($item['variant']?->product_id),
                        $item['variant_id']
                    ),
                    // FIX 1: persist raw discount type + value for lossless restore
                    'discount_type'      => $item['discount_type'],
                    'discount_value'     => $item['discount_value'],
                    'discount_amount'    => $item['discount_amount'],
                    'tax_amount'         => $item['tax_amount'],   // Phase 2 — per-product tax
                    'total_price'        => $item['total_price'],
                    // Pin the exact inventory row this line drew from (see reservation model).
                    'inventory_item_id'  => $item['inventory']?->id,
                ]);

                // Deduct stock via the model's helper (logs transaction automatically)
                $item['inventory']->adjustQuantity(
                    -$item['quantity'],
                    'sale',
                    Order::class,
                    $order->id,
                    $user->id
                );
            }

            // Immediate paid sale — the goods leave the shelf now. Mark it
            // committed (so a later void restores the physical count via the
            // reservation model) and flag the serialized units sold.
            $order->forceFill(['stock_committed_at' => now()])->save();
            ProductSerialService::syncSoldForOrder($order);

            // -- 6. Payment records - one per split payment -------------------
            $totalCashForRegister   = 0;
            $totalCardForRegister   = 0;
            $totalMpesaForRegister  = 0;
            $totalSalesForRegister  = 0;
            $primaryChange          = 0;

            foreach ($paymentsInput as $pmt) {
                $pmtAmount       = (float) $pmt['amount'];
                $pmtIsCash       = $isCashTypeSale($pmt['method'] ?? '');
                $pmtNeedsApproval = $needsApprovalSale($pmt['method'] ?? '');
                $pmtCashRec = $pmtIsCash ? (float) ($pmt['cash_received'] ?? $pmtAmount) : null;
                $pmtChange  = $pmtIsCash ? max(0, ($pmtCashRec ?? $pmtAmount) - $pmtAmount) : null;
                Payment::create([
                    'recorded_by' => $user->id,   // who took it at the till (4D)
                    'order_id'           => $order->id,
                    'amount'             => $pmtAmount,
                    'currency_code'      => $currencyCode,
                    'payment_method'     => $pmt['method'],
                    // A tender awaiting approval is held pending until an admin
                    // reviews it; everything else settles instantly.
                    'status'             => $pmtNeedsApproval ? 'pending' : 'paid',
                    'requires_approval'  => $pmtNeedsApproval,
                    'approval_status'    => $pmtNeedsApproval ? 'pending_review' : null,
                    'provider_reference' => $pmt['reference'] ?? null,
                    'phone_number'       => $pmt['method'] === 'mpesa'
                        ? ($validated['customer_phone'] ?? null) : null,
                    'cash_received'      => $pmtCashRec,
                    'change_given'       => $pmtChange,
                    'paid_at'            => $pmtNeedsApproval ? null : now(),
                ]);

                // Only settled tenders touch the register. A pending-approval
                // payment must never inflate the drawer or the sales aggregates
                // until it is approved.
                if ($pmtNeedsApproval) {
                    continue;
                }
                $totalSalesForRegister += $pmtAmount;
                if ($pmtIsCash) {
                    $totalCashForRegister += $pmtAmount;
                    $primaryChange = $pmtChange ?? 0;
                } elseif ($pmt['method'] === 'card') {
                    $totalCardForRegister += $pmtAmount;
                } elseif ($pmt['method'] === 'mpesa') {
                    $totalMpesaForRegister += $pmtAmount;
                }
            }

            // -- 7. Register update — every sale on an open register updates the
            // aggregates + transaction count; only the cash portion moves
            // expected_cash and the ledger. (Non-cash sales were dropped entirely.)
            // In the SALE's currency (Step 2): a dollar sale fills the till's
            // USD row, never its shilling figure. TillDrawer mirrors the till's
            // own currency to the register columns and writes the MON-3 ledger row.
            if ($register) {
                app(\App\Services\Tills\TillDrawer::class)->take($register, $currencyCode, [
                    'cash'  => $totalCashForRegister,
                    'card'  => $totalCardForRegister,
                    'mpesa' => $totalMpesaForRegister,
                ], $order->id, $user->id);
            }

            // -- 8. Production orders for Made-to-Order / backorder items -----
            // For each production_item in the request, create a draft ProductionOrder
            // linked back to this sale. These are confirmed once the customer has paid.
            $raisedProductionOrders = [];
            $productionItems = $validated['production_items'] ?? [];

            foreach ($productionItems as $pi) {
                $prodOrderNumber = 'PO-' . date('ymd') . '-' . strtoupper(Str::random(5));
                while (DB::table('production_orders')->where('order_number', $prodOrderNumber)->exists()) {
                    $prodOrderNumber = 'PO-' . date('ymd') . '-' . strtoupper(Str::random(5));
                }

                // Determine a sensible due date — default 14 days from now
                $dueDate = now()->addDays(14)->toDateString();

                $productionOrderId = DB::table('production_orders')->insertGetId([
                    'order_number'       => $prodOrderNumber,
                    'product_id'         => $pi['product_id'],
                    'product_variant_id' => $pi['variant_id'] ?? null,
                    'quantity'           => $pi['quantity'],
                    'priority'           => 'normal',
                    'status'             => 'draft',
                    'outlet_id'          => $outletId,
                    'customer_order_id'  => $order->id,
                    'is_customer_order'  => true,
                    'due_date'           => $dueDate,
                    'notes'              => "Raised from POS sale {$order->order_number}",
                    'created_by'         => $user->id,
                    'created_at'         => now(),
                    'updated_at'         => now(),
                ]);

                $raisedProductionOrders[] = $prodOrderNumber;

                // Add per-item notes to the production order
                if (!empty($pi['production_notes'])) {
                    DB::table('production_orders')
                        ->where('id', $productionOrderId)
                        ->update(['notes' => $pi['production_notes'], 'updated_at' => now()]);
                }
            }

            DB::commit();

            // Phase 2 — post-commit notifications and audit
            try {
                NotificationService::orderPlaced($order->id, $order->order_number, $outletId);
            } catch (\Exception) {}

            try {
                ActivityLogService::log('pos_sale_created', $order, [
                    'order_number'   => $order->order_number,
                    'outlet_id'      => $outletId,
                    'total_amount'   => $order->total_amount,
                    'currency'       => $order->currency_code,
                    'item_count'     => count($validated['items']),
                    'payment_method' => $paymentsInput[0]['method'] ?? 'cash',
                    'customer_id'    => $validated['customer_id'] ?? null,
                ]);
            } catch (\Exception) {}

            // -- Post-commit: attach proof of payment if provided ---------------
            if ($request->hasFile('proof_of_payment')) {
                $file = $request->file('proof_of_payment');
                $path = $file->store("payment-proofs/{$order->id}", 'private');
                // Attach the proof to a payment that is actually awaiting approval
                // (those the loop already marked pending). Falling back to the
                // first non-cash/non-gateway payment keeps legacy behaviour when
                // no method was flagged. Order/payment status was already set
                // correctly above, so we only attach the file here.
                $targetPaymentId = DB::table('payments')
                    ->where('order_id', $order->id)
                    ->where('requires_approval', true)
                    ->value('id');
                if (!$targetPaymentId) {
                    $cashTypeCodes = collect($inputMethodCodes)
                        ->filter(fn ($c) => $isCashTypeSale($c))
                        ->push('cash', 'mpesa', 'card')
                        ->unique()
                        ->values()
                        ->toArray();
                    $targetPaymentId = DB::table('payments')
                        ->where('order_id', $order->id)
                        ->whereNotIn('payment_method', $cashTypeCodes)
                        ->value('id');
                    if ($targetPaymentId) {
                        DB::table('payments')->where('id', $targetPaymentId)->update([
                            'requires_approval' => true,
                            'approval_status'   => 'pending_review',
                            'status'            => 'pending',
                            'paid_at'           => null,
                            'updated_at'        => now(),
                        ]);
                        $order->update(['payment_status' => 'pending_approval', 'status' => 'processing']);
                    }
                }
                if ($targetPaymentId) {
                    DB::table('payments')->where('id', $targetPaymentId)->update([
                        'proof_of_payment_path' => $path,
                        'updated_at'            => now(),
                    ]);
                }
            }

            // Notify admin per payment, keyed off the actual saved record so the
            // notification always matches the row: cash / I&M settle instantly →
            // paymentReceived (reconciliation); a tender awaiting approval →
            // paymentApprovalRequired (goes to the approvals queue).
            try {
                foreach ($order->fresh(['payments'])->payments as $pmtModel) {
                    $code = $pmtModel->payment_method;
                    if ($needsApprovalSale($code)) {
                        NotificationService::paymentApprovalRequired(
                            $pmtModel->id,
                            $pmtModel->payment_number,
                            $order->id,
                            $order->order_number,
                            (float) $pmtModel->amount,
                            $order->currency_code,
                            $order->customer_country_code ?? ''
                        );
                    } elseif ($isCashTypeSale($code)) {
                        NotificationService::paymentReceived(
                            $pmtModel->id,
                            $pmtModel->payment_number,
                            $order->id,
                            $order->order_number,
                            (float) $pmtModel->amount,
                            $order->currency_code,
                            $code
                        );
                    }
                }
            } catch (\Exception) {}

            $change = round($primaryChange, 2);

            return response()->json([
                'message'           => 'Sale completed successfully.',
                'order'             => $this->transformSaleOrder($order->load('items')),
                'change'            => $change,
                'production_orders' => $raisedProductionOrders,
            ], 201);

        } catch (\Illuminate\Database\UniqueConstraintViolationException $e) {
            // Two submits of the same attempt raced: both missed the read-check
            // above, both inserted, and the unique index rejected this one. The
            // other has already created the sale — hand back its order rather
            // than an error. This is the case the index exists for; without it
            // the read-check alone would be a race, not a guard.
            DB::rollBack();
            $replay = $this->findReplayedOrder($validated['client_request_id'] ?? null);
            if ($replay) {
                return response()->json([
                    'message'           => 'Sale already completed.',
                    'order'             => $this->transformSaleOrder($replay->load('items')),
                    'change'            => 0,
                    'production_orders' => [],
                    'replay'            => true,
                ], 200);
            }
            Log::error('POS sale failed', ['error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to complete sale. Please try again.'], 500);
        } catch (\Symfony\Component\HttpKernel\Exception\HttpExceptionInterface $e) {
            // A deliberate abort() — a refusal this method MEANT to give, such
            // as the discount ceiling. Without this the \Throwable arm below
            // swallows it and answers 500, which tells the cashier the till is
            // broken when in fact they were declined. Every other refusal in
            // this method returns a response rather than throwing, which is why
            // the masking went unnoticed.
            DB::rollBack();
            throw $e;
        } catch (\Throwable $e) {
            DB::rollBack();
            Log::error('POS sale failed', ['error' => $e->getMessage(), 'trace' => $e->getTraceAsString()]);
            return response()->json(['message' => 'Failed to complete sale. Please try again.'], 500);
        }
    }

    public function sales(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id'      => 'required|exists:outlets,id',
            'date'           => 'nullable|date',
            'start_date'     => 'nullable|date',
            'end_date'       => 'nullable|date',
            'search'         => 'nullable|string|max:100',
            'per_page'       => 'nullable|integer|min:1|max:100',
            // When true, returns only orders created by the authenticated user,
            // bypassing the orders.view permission check. Every cashier can always
            // see their own orders from the POS history drawer.
            'my_orders_only' => 'nullable|boolean',
        ]);

        $outletId     = (int) $validated['outlet_id'];
        $myOrdersOnly = !empty($validated['my_orders_only']);
        $user         = $request->user();

        $this->authoriseOutletAccess($user, $outletId);

        $query = Order::with(['items', 'payments'])  // FIX 6: payments now eager-loaded
            ->where('outlet_id', $outletId)
            ->where('order_type', 'pos')
            ->orderBy('created_at', 'desc');

        // When my_orders_only is set, restrict to the authenticated user's own
        // orders regardless of any orders.view permission they may or may not hold.
        if ($myOrdersOnly) {
            $query->where('created_by', $user->id);
        }

        if (!empty($validated['date'])) {
            $query->whereDate('created_at', $validated['date']);
        } elseif (!empty($validated['start_date'])) {
            $query->whereDate('created_at', '>=', $validated['start_date'])
                  ->whereDate('created_at', '<=', $validated['end_date'] ?? now());
        } else {
            $query->whereDate('created_at', today());
        }

        if (!empty($validated['search'])) {
            $term = trim($validated['search']);
            if ($term !== '') {
                \App\Support\SalesSearch::orders($query, $term, $user,
                    \App\Support\SalesSearch::contactsAllowed($user, 'pos.access', $term));
            }
        }

        $sales = $query->paginate($validated['per_page'] ?? 50);

        return response()->json([
            'data' => collect($sales->items())->map(fn ($o) => $this->transformSaleOrder($o)),
            'meta' => [
                'total'        => $sales->total(),
                'current_page' => $sales->currentPage(),
                'last_page'    => $sales->lastPage(),
            ],
        ]);
    }

    public function saleDetail(Request $request, int $id): JsonResponse
    {
        $order = Order::with(['items', 'outlet:id,name,address_line1,city,phone'])
            ->where('order_type', 'pos')
            ->findOrFail($id);

        $this->authoriseOutletAccess($request->user(), $order->outlet_id);

        return response()->json(['sale' => $this->transformSaleOrder($order)]);
    }

    /**
     * Ask for a sale to be voided (Phase 4B part 2). Nobody voids directly any
     * more: this raises a pos_void request on the approval engine, and the
     * sale is voided only when its last band signs — the outlet manager's PIN
     * on this till, or the Approvals inbox (App\Services\Pos\TillReversals).
     * Refused once the sale's till is closed: a refund is the route then.
     */
    public function voidSale(Request $request, int $id): JsonResponse
    {
        $validated = $request->validate(['reason' => 'required|string|max:500']);

        $order = $this->findPosSaleForAction($id);
        $this->authoriseOutletAccess($request->user(), $order->outlet_id);

        $approval = app(TillReversals::class)->requestVoid($order, $validated['reason'], $request->user());

        return response()->json([
            'message'  => $approval->isPending() ? 'Void requested. It needs an approver\'s signature before the sale is voided.' : 'Sale voided.',
            'approval' => app(ApprovalEngine::class)->present($approval->load(['signatures.signer', 'maker']), $request->user()),
            'pending'  => app(TillReversals::class)->pendingForOrder($order->id),
        ], 202);
    }

    public function emailReceipt(Request $request, int $id): JsonResponse
    {
        $validated = $request->validate(['email' => 'required|email|max:255']);
        $order = Order::with(['items', 'outlet'])->where('order_type', 'pos')->findOrFail($id);

        // TODO: dispatch SendPosReceiptMail::dispatch($order, $validated['email'])
        Log::info('POS receipt email queued', ['order_id' => $id, 'email' => $validated['email']]);

        return response()->json(['message' => 'Receipt sent to ' . $validated['email']]);
    }

    /**
     * Authorize dispatch (hand-over) of a paid POS sale.
     *
     * The control that closes the "who confirms what leaves the shop matches
     * what was paid?" gap: only a holder of orders.authorize_dispatch may release
     * goods. Records who authorized it and when, marks the order handed-over
     * (completed), and moves its serialized units sold → dispatched so the shelf
     * and the paper trail agree on exactly what went out.
     */
    public function authorizeDispatch(Request $request, int $id): JsonResponse
    {
        $order = $this->findPosSaleForAction($id);
        $this->authoriseOutletAccess($request->user(), $order->outlet_id);

        if (in_array($order->status, ['cancelled', 'voided', 'refunded'])) {
            return response()->json(['message' => 'This order is cancelled and cannot be dispatched.'], 422);
        }
        if ($order->dispatched_at) {
            return response()->json(['message' => 'This order has already been dispatched.'], 422);
        }
        if ($order->payment_status !== 'paid') {
            return response()->json(['message' => 'The order must be fully paid before dispatch can be authorized.'], 422);
        }

        DB::beginTransaction();
        try {
            $order->update([
                'dispatched_at' => now(),
                'dispatched_by' => $request->user()->id,
                'status'        => 'completed',
                'completed_at'  => $order->completed_at ?? now(),
            ]);

            ProductSerialService::dispatchForOrder($order);

            // Made-to-order garments held for this customer leave stock now.
            MtoFulfilment::collectForOrder($order, $request->user()->id);

            DB::commit();
        } catch (\Throwable $e) {
            DB::rollBack();
            Log::error('POS dispatch authorization failed', ['order_id' => $id, 'error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to authorize dispatch. Please try again.'], 500);
        }

        try {
            ActivityLogService::log('pos_dispatch_authorized', $order, [
                'order_number'  => $order->order_number,
                'authorized_by' => $request->user()->id,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => 'Dispatch authorized — goods released for hand-over.',
            'order'   => $this->transformSaleOrder($order->fresh(['items', 'payments'])),
        ]);
    }

    // --- Returns --------------------------------------------------------------

    /**
     * Ask for a refund (POS return) (Phase 4B part 2). Prices the lines as the
     * till always has and raises a pos_refund request; nothing moves — no
     * stock, no cash, no order_returns row — until the last band signs, and
     * then the refund is written as a NEW transaction, never an edit of the
     * sale (App\Services\Pos\TillReversals::executeRefund).
     */
    public function processReturn(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'original_order_id'          => 'required|exists:orders,id',
            'items'                      => 'required|array|min:1',
            'items.*.variant_id'         => 'nullable|exists:product_variants,id',
            'items.*.quantity'           => 'required|integer|min:1',
            'reason'                     => 'required|string|max:500',
            'refund_method'              => 'required|in:cash,mpesa,store_credit,card',
        ]);

        $order = $this->findPosSaleForAction((int) $validated['original_order_id']);

        if ($order->order_type !== 'pos') {
            return response()->json(['message' => 'Only POS orders can be returned via this endpoint.'], 422);
        }

        $this->authoriseOutletAccess($request->user(), $order->outlet_id);

        [$refund, $approval] = app(TillReversals::class)->requestRefund($order, $validated, $request->user());

        return response()->json([
            'message'           => $approval->isPending() ? 'Refund requested. It needs an approver\'s signature before the refund is made.' : 'Refund approved.',
            'refund_request_id' => $refund->id,
            'refund_amount'     => (float) $refund->refund_amount,
            'approval'          => app(ApprovalEngine::class)->present($approval->load(['signatures.signer', 'maker']), $request->user()),
            'pending'           => app(TillReversals::class)->pendingForOrder($order->id),
        ], 202);
    }

    public function returns(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id' => 'required|exists:outlets,id',
            'date'      => 'nullable|date',
        ]);

        $returns = OrderReturn::with(['order:id,order_number,outlet_id', 'createdBy:id,first_name,last_name'])
            ->whereHas('order', fn ($q) => $q->where('outlet_id', $validated['outlet_id']))
            ->when($validated['date'] ?? null, fn ($q) => $q->whereDate('created_at', $validated['date']))
            ->latest()
            ->paginate(30);

        return response()->json($returns);
    }

    // --- Shipping Methods (for POS checkout picker) ---------------------------

    public function shippingMethods(Request $request): JsonResponse
    {
        $methods = DB::table('shipping_methods')
            ->leftJoin('shipping_zones', 'shipping_methods.shipping_zone_id', '=', 'shipping_zones.id')
            ->where('shipping_methods.is_active', true)
            ->select(
                'shipping_methods.id',
                'shipping_methods.name',
                'shipping_methods.description',
                'shipping_methods.delivery_time',
                'shipping_methods.cost_type',
                'shipping_methods.flat_rate',
                'shipping_methods.min_order_amount',
                'shipping_methods.sort_order',
                'shipping_zones.name as zone_name'
            )
            ->orderBy('shipping_methods.sort_order')
            ->orderBy('shipping_methods.name')
            ->get();

        // The fee in the cart's currency (ShippingFee), so a USD cart is not
        // shown — or charged — the shilling figure. null: no pricing rate.
        $currency = strtoupper((string) request()->query('currency', 'KES'));
        $methods  = $methods->map(function ($m) use ($currency) {
            try {
                $m->fee = \App\Support\ShippingFee::inCurrency(\App\Models\ShippingMethod::find($m->id), 0.0, $currency);
            } catch (\Illuminate\Validation\ValidationException) {
                $m->fee = null;
            }
            $m->fee_currency = $currency;
            return $m;
        });

        return response()->json(['data' => $methods]);
    }

    public function searchCustomers(Request $request): JsonResponse
    {
        // Phase 4A anti-scraping (App\Support\CustomerSearch): 3 real
        // characters, wildcards literal, at most 20 rows, 30 a minute
        // (throttle:customer-search on the route), scope BEFORE matching, and
        // an answer of id + name + phone, in full only for a role that holds
        // contacts in full (CustomerContacts::policyFor).
        $validated = $request->validate([
            'q'        => 'required|string|max:100',
            'per_page' => 'nullable|integer|min:1|max:' . \App\Support\CustomerSearch::MAX_RESULTS,
        ]);

        $q      = \App\Support\CustomerSearch::term($validated['q']);
        $like   = \App\Support\CustomerSearch::contains($q);
        $prefix = \App\Support\CustomerSearch::escape($q) . '%';
        $phone  = \App\Support\CustomerSearch::wholePhone($q);
        $user   = $request->user();
        $full   = \App\Support\CustomerContacts::policyFor($user, 'pos.access')['contacts']
            === \App\Support\CustomerContacts::FULL;

        $customers = \App\Models\Customer::with('user:id,first_name,last_name,phone')
            ->where(function ($query) use ($like, $phone, $user) {
                // Inside the caller's customers: match on name, phone, email.
                $query->where(function ($inScope) use ($like, $user) {
                    $inScope->searchableBy($user)->where(function ($m) use ($like) {
                        // Most customers have their name on the customers row
                        // itself (POS "New", attach-at-order, imports) with no
                        // linked user — search that FIRST, then a linked user.
                        $m->where('first_name', 'ILIKE', $like)
                            ->orWhere('last_name', 'ILIKE', $like)
                            ->orWhere('email',     'ILIKE', $like)
                            ->orWhere('phone',     'ILIKE', $like)
                            ->orWhereRaw("TRIM(CONCAT(COALESCE(first_name,''), ' ', COALESCE(last_name,''))) ILIKE ?", [$like])
                            ->orWhereHas('user', function ($uq) use ($like) {
                                $uq->where('first_name', 'ILIKE', $like)
                                   ->orWhere('last_name',  'ILIKE', $like)
                                   ->orWhere('email',       'ILIKE', $like)
                                   ->orWhere('phone',       'ILIKE', $like)
                                   ->orWhereRaw("CONCAT(first_name, ' ', last_name) ILIKE ?", [$like]);
                            });
                    });
                });
                // Anywhere: the WHOLE number of the person at the counter.
                // Knowing it is the point — and the answer is an echo of what
                // was typed, so the till never needs a duplicate record.
                if ($phone !== null) {
                    $query->orWhereRaw('normalize_phone(customers.phone) = normalize_phone(?)', [$phone]);
                }
            })
            // Prefix matches (name/phone that STARTS with the query) rank first,
            // then alphabetically — so typing "mos" surfaces "Moses" at the top.
            ->orderByRaw(
                "CASE WHEN first_name ILIKE ? OR last_name ILIKE ? OR phone ILIKE ? THEN 0 ELSE 1 END",
                [$prefix, $prefix, $prefix],
            )
            ->orderByRaw("TRIM(CONCAT(COALESCE(first_name,''), ' ', COALESCE(last_name,'')))")
            ->limit($validated['per_page'] ?? 8)
            ->get()
            ->map(function ($c) use ($full) {
                // Prefer the customer's own name, fall back to a linked user.
                $first = $c->first_name ?: $c->user?->first_name;
                $last  = $c->last_name  ?: $c->user?->last_name;
                $phone = $c->phone ?? $c->user?->phone;

                return [
                    'id'    => $c->id,
                    'name'  => trim(($first ?? '') . ' ' . ($last ?? '')) ?: "Customer #{$c->id}",
                    'phone' => $phone && !$full ? \App\Support\CustomerContacts::maskPhone($phone) : $phone,
                ];
            });

        return response()->json(['data' => $customers]);
    }

    // --- User End-of-Day Report -----------------------------------------------

    /**
     * GET /admin/pos/reports/user-eod?outlet_id=X&date=YYYY-MM-DD
     *
     * Returns this cashier's personal EoD summary for the given date:
     * - All POS orders they created at that outlet on that date
     * - Per-order: customer name, items, total, amount paid, outstanding balance
     * - Any existing EoD report (order notes + day sentiments) if already submitted
     */
    public function getUserEodReport(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id' => 'required|exists:outlets,id',
            'date'      => 'nullable|date_format:Y-m-d',
        ]);

        $outletId = (int) $validated['outlet_id'];
        $date     = $validated['date'] ?? today()->toDateString();
        $user     = $request->user();

        $this->authoriseOutletAccess($user, $outletId);

        // Find this user's register that covers the given date
        $register = CashRegister::where('outlet_id', $outletId)
            ->where('opened_by', $user->id)
            ->whereDate('opened_at', $date)
            ->latest('opened_at')
            ->first();

        // Fallback: register opened on a prior day but still active on this date
        if (!$register) {
            $register = CashRegister::where('outlet_id', $outletId)
                ->where('opened_by', $user->id)
                ->whereDate('opened_at', '<=', $date)
                ->where(function ($q) use ($date) {
                    $q->whereNull('closed_at')
                      ->orWhereDate('closed_at', '>=', $date);
                })
                ->latest('opened_at')
                ->first();
        }

        // Fetch all orders created by this user on this date at this outlet
        $orders = Order::with(['items', 'payments'])
            ->where('outlet_id', $outletId)
            ->where('order_type', 'pos')
            ->where('created_by', $user->id)
            ->whereDate('created_at', $date)
            ->whereNotIn('status', ['voided', 'cancelled'])
            ->orderBy('created_at')
            ->get();

        // The money is the same day the supervisor reviews (eodDayOrders):
        // settled payments net of refunds, sales only in the totals, each
        // currency at its order's reporting rate (F4/F5, 2026-11-04).
        $day   = $this->eodDayOrders((object) ['outlet_id' => $outletId, 'user_id' => $user->id, 'report_date' => $date])->keyBy('id');
        $sales = $day->where('counts_as_sale', true)->values();

        $salesMoney   = \App\Support\MoneyByCurrency::of($sales, 'total_amount', 'currency_code', 'reporting_rate_to_kes');
        $paidMoney    = \App\Support\MoneyByCurrency::of($sales, 'amount_paid', 'currency_code', 'reporting_rate_to_kes');
        $balanceMoney = \App\Support\MoneyByCurrency::of($sales, 'balance', 'currency_code', 'reporting_rate_to_kes');

        $ordersData = $orders->map(function (Order $order) use ($day) {
            $money   = $day[$order->id];
            $paid    = $money->amount_paid;
            $balance = $money->balance;

            $customerName = trim(
                ($order->customer_first_name ?? '') . ' ' . ($order->customer_last_name ?? '')
            ) ?: null;

            if (!$customerName && $order->customer_id) {
                $customer = DB::table('customers')
                    ->where('id', $order->customer_id)
                    ->select(DB::raw("TRIM(CONCAT(COALESCE(first_name,''), ' ', COALESCE(last_name,''))) as name"))
                    ->first();
                $customerName = $customer?->name ?: null;
            }

            return [
                'id'            => $order->id,
                'order_number'  => $order->order_number,
                'customer_name' => $customerName ?: 'Walk-in',
                'items'         => $order->items->map(fn ($i) => [
                    'product_name' => $i->product_name,
                    'variant_name' => $i->variant_name,
                    'quantity'     => (int) $i->quantity,
                    'unit_price'   => (float) $i->unit_price,
                    'total_price'  => (float) $i->total_price,
                ])->values(),
                'currency_code'  => $money->currency_code,
                'total_amount'   => round((float) $order->total_amount, 2),
                'amount_paid'    => round($paid, 2),
                'balance'        => round($balance, 2),
                'payment_status' => $order->payment_status,
                'counts_as_sale' => $money->counts_as_sale,
                'created_at'     => $order->created_at->toIso8601String(),
                'eod_note'       => null, // merged from report below
            ];
        })->values()->toArray();

        // Fetch existing EoD report (if submitted previously)
        $existingReport = null;
        if ($register) {
            $report = DB::table('cash_register_eod_reports')
                ->where('register_id', $register->id)
                ->where('user_id', $user->id)
                ->whereDate('report_date', $date)
                ->first();

            if ($report) {
                $orderNotes = json_decode($report->order_notes ?? '{}', true) ?: [];

                // Merge per-order notes back into the orders array
                foreach ($ordersData as &$o) {
                    $o['eod_note'] = $orderNotes[strval($o['id'])] ?? null;
                }
                unset($o);

                $existingReport = [
                    'id'           => $report->id,
                    'sentiments'   => $report->sentiments ?? '',
                    'order_notes'  => $orderNotes,
                    'submitted_at' => $report->submitted_at,
                    // The clerk's side of the loop. Without these she is still
                    // submitting into a void — an acknowledgement she cannot see
                    // is worth nothing, and a question she cannot see cannot be
                    // answered.
                    'acknowledged_at' => $report->acknowledged_at,
                    'comments'        => $this->eodComments((int) $report->id),
                ];
            }
        }

        $userName = trim("{$user->first_name} {$user->last_name}") ?: $user->email;

        return response()->json([
            'summary' => [
                'date'            => $date,
                'register_id'     => $register?->id,
                'user_name'       => $userName,
                'outlet_name'     => Outlet::find($outletId)?->name,
                'order_count'     => $sales->count(),
                'total_sales'     => round((float) $salesMoney['kes_total'], 2),
                'total_paid'      => round((float) $paidMoney['kes_total'], 2),
                'total_balance'   => round((float) $balanceMoney['kes_total'], 2),
                'sales_by_currency'   => $salesMoney['by_currency'],
                'paid_by_currency'    => $paidMoney['by_currency'],
                'balance_by_currency' => $balanceMoney['by_currency'],
                'money_basis'         => 'KES at the reporting rate',
                'orders'          => $ordersData,
                'existing_report' => $existingReport,
            ],
        ]);
    }

    /**
     * POST /admin/pos/reports/user-eod
     *
     * Saves (or updates) the cashier's personal EoD report for today.
     * Sets submitted_at, which unblocks the closeRegister endpoint.
     * May be called multiple times — subsequent calls update the existing report.
     */
    public function saveUserEodReport(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id'     => 'required|exists:outlets,id',
            'date'          => 'required|date_format:Y-m-d',
            'register_id'   => 'required|exists:cash_registers,id',
            'order_notes'   => 'nullable|array',
            'order_notes.*' => 'nullable|string|max:1000',
            'sentiments'    => 'nullable|string|max:20000',
        ]);

        $outletId   = (int) $validated['outlet_id'];
        $registerId = (int) $validated['register_id'];
        $date       = $validated['date'];
        $user       = $request->user();

        $this->authoriseOutletAccess($user, $outletId);

        // Verify the register belongs to this user
        $till = CashRegister::where('id', $registerId)
            ->where('opened_by', $user->id)
            ->firstOrFail();

        // A report is for a day this till traded: from the day it opened to
        // today. A future date — or one before it opened — would satisfy the
        // close guard (TillGate::reportFiled) with a report about nothing.
        $opened = $till->opened_at?->toDateString();
        if ($date > today()->toDateString() || ($opened && $date < $opened)) {
            return response()->json([
                'message' => 'A report must be for a day this till was open'
                    . ($opened ? " ({$opened} to today)." : '.'),
            ], 422);
        }

        // Only keep non-empty notes
        $cleanNotes = collect($validated['order_notes'] ?? [])
            ->filter(fn ($v) => is_string($v) && trim($v) !== '')
            ->toArray();

        $now = now();

        // sentiments is WYSIWYG HTML rendered in the admin console and the EoD
        // email; sanitise to a safe allow-list on the way in so neither reader
        // ever receives an executable payload (stored-XSS fix).
        $cleanSentiments = HtmlSanitizer::sentiments($validated['sentiments'] ?? null);

        $existing = DB::table('cash_register_eod_reports')
            ->where('register_id', $registerId)
            ->where('user_id', $user->id)
            ->whereDate('report_date', $date)
            ->first();

        if ($existing) {
            DB::table('cash_register_eod_reports')
                ->where('id', $existing->id)
                ->update([
                    'order_notes'  => json_encode($cleanNotes),
                    'sentiments'   => $cleanSentiments,
                    'submitted_at' => $now,
                    'updated_at'   => $now,
                ]);
            $reportId = $existing->id;
        } else {
            $reportId = DB::table('cash_register_eod_reports')->insertGetId([
                'register_id'  => $registerId,
                'user_id'      => $user->id,
                'outlet_id'    => $outletId,
                'report_date'  => $date,
                'order_notes'  => json_encode($cleanNotes),
                'sentiments'   => $cleanSentiments,
                'submitted_at' => $now,
                'created_at'   => $now,
                'updated_at'   => $now,
            ]);
        }

        try {
            ActivityLogService::log('eod_report_submitted', null, [
                'register_id'    => $registerId,
                'outlet_id'      => $outletId,
                'date'           => $date,
                'note_count'     => count($cleanNotes),
                'has_sentiments' => !empty($cleanSentiments),
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message'   => 'End of Day report saved successfully.',
            'report_id' => $reportId,
        ]);
    }

    /**
     * GET /admin/pos/reports/eod-admin
     *
     * Admin listing of all submitted EoD reports across outlets and users.
     * Supports date range, outlet, and user filters.
     * Also returns the set of users who have submitted within the period
     * (for populating the cashier filter dropdown).
     */
    public function adminListEodReports(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'from'      => 'nullable|date_format:Y-m-d',
            'to'        => 'nullable|date_format:Y-m-d',
            'outlet_id' => 'nullable|exists:outlets,id',
            'user_id'   => 'nullable|exists:users,id',
            // FIX: pagination params, same pattern as the other paginated
            // list endpoints (StockTransfersPage, PurchaseOrdersPage, etc).
            'page'      => 'nullable|integer|min:1',
            'per_page'  => 'nullable|integer|min:1|max:100',
        ]);

        $from     = $validated['from'] ?? now()->subDays(30)->toDateString();
        $to       = $validated['to']   ?? today()->toDateString();
        $outletId = isset($validated['outlet_id']) ? (int) $validated['outlet_id'] : null;
        $userId   = isset($validated['user_id'])   ? (int) $validated['user_id']   : null;
        // FIX: page/per_page, same defaults as the other list endpoints
        $page     = (int) ($validated['page'] ?? 1);
        $perPage  = (int) ($validated['per_page'] ?? 20);

        $query = DB::table('cash_register_eod_reports as r')
            ->join('users as u',   'u.id', '=', 'r.user_id')
            ->join('outlets as o', 'o.id', '=', 'r.outlet_id')
            ->whereBetween('r.report_date', [$from, $to])
            ->whereNotNull('r.submitted_at')
            ->when($outletId, fn ($q) => $q->where('r.outlet_id', $outletId))
            ->when($userId,   fn ($q) => $q->where('r.user_id', $userId));

        // A reviewer reads her own outlets' reports, not every outlet's
        // (owner, 2026-10-15): an outlet manager is bounded to her outlets;
        // the owner, admin and finance (role scope all) are not.
        \App\Services\DataScopeResolver::boundToOutlets($query, $request->user(), 'pos.eod_review', 'r.outlet_id');

        // FIX: paginate the raw query BEFORE the expensive per-row KPI mapping
        // below. Each row's KPI calculation issues its own DB query (orders +
        // payments), so pagination must happen here - paginating the post-
        // mapped collection in PHP would still fetch and compute KPIs for
        // every row in the date range before throwing most of them away,
        // saving nothing on every request.
        $paginated = (clone $query)
            ->select([
                'r.id',
                'r.report_date',
                'r.submitted_at',
                'r.outlet_id',
                'o.name as outlet_name',
                'r.user_id',
                DB::raw("TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))) as user_name"),
                'r.order_notes',
                'r.sentiments',
            ])
            ->orderByDesc('r.report_date')
            ->orderBy('u.first_name')
            ->paginate($perPage, ['*'], 'page', $page);

        $rows = collect($paginated->items());

        // For each report, compute order-level KPIs by joining back to orders
        $reportData = $rows->map(function ($row) {
            $orderNotes = json_decode($row->order_notes ?? '{}', true) ?: [];

            // The cashier's day: sales only (eodDayOrders).
            $orders = $this->eodDayOrders($row)->where('counts_as_sale', true)->values();

            $salesMoney   = \App\Support\MoneyByCurrency::of($orders, 'total_amount', 'currency_code', 'reporting_rate_to_kes');
            $paidMoney    = \App\Support\MoneyByCurrency::of($orders, 'amount_paid', 'currency_code', 'reporting_rate_to_kes');
            $balanceMoney = \App\Support\MoneyByCurrency::of($orders, 'balance', 'currency_code', 'reporting_rate_to_kes');
            $totalSales   = $salesMoney['kes_total'];
            $totalPaid    = $paidMoney['kes_total'];
            $totalBalance = $balanceMoney['kes_total'];

            return [
                'id'             => $row->id,
                'report_date'    => $row->report_date,
                'submitted_at'   => $row->submitted_at,
                'outlet_id'      => $row->outlet_id,
                'outlet_name'    => $row->outlet_name,
                'user_id'        => $row->user_id,
                'user_name'      => trim($row->user_name) ?: 'Unknown',
                'order_count'    => $orders->count(),
                'total_sales'    => round((float) $totalSales, 2),
                'sales_by_currency'   => $salesMoney['by_currency'],
                'paid_by_currency'    => $paidMoney['by_currency'],
                'balance_by_currency' => $balanceMoney['by_currency'],
                'money_basis'         => 'KES at the reporting rate',
                'total_paid'     => round((float) $totalPaid, 2),
                'total_balance'  => round((float) $totalBalance, 2),
                'has_sentiments' => !empty(trim($row->sentiments ?? '')),
                'note_count'     => count(array_filter($orderNotes, fn ($v) => is_string($v) && trim($v) !== '')),
            ];
        });

        // Distinct users for the filter dropdown - intentionally NOT paginated;
        // this populates a <select> and must reflect the full filtered range.
        $users = DB::table('cash_register_eod_reports as r')
            ->join('users as u', 'u.id', '=', 'r.user_id')
            ->whereBetween('r.report_date', [$from, $to])
            ->whereNotNull('r.submitted_at')
            ->when($outletId, fn ($q) => $q->where('r.outlet_id', $outletId))
            ->where(fn ($q) => \App\Services\DataScopeResolver::boundToOutlets($q, $request->user(), 'pos.eod_review', 'r.outlet_id'))
            ->distinct()
            ->select([
                'r.user_id as id',
                DB::raw("TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))) as name"),
            ])
            ->orderBy('name')
            ->get()
            ->map(fn ($u) => ['id' => $u->id, 'name' => trim($u->name) ?: 'Unknown']);

        return response()->json([
            'data'  => $reportData->values(),
            // FIX: meta block, same shape as every other paginated list endpoint
            'meta'  => [
                'current_page' => $paginated->currentPage(),
                'last_page'    => $paginated->lastPage(),
                'from'         => $paginated->firstItem(),
                'to'           => $paginated->lastItem(),
                'total'        => $paginated->total(),
            ],
            'users' => $users->values(),
            // The outlet filter. Served here because a reviewer need not hold
            // a till (finance does not), and /admin/pos/outlets is pos.access.
            // Only the outlets this reviewer reads (owner, 2026-10-15), so the
            // names are no wider than the list itself.
            'outlets' => tap(DB::table('outlets')->where('is_active', true), fn ($q) => \App\Services\DataScopeResolver::boundToOutlets($q, $request->user(), 'pos.eod_review', 'id'))
                ->orderBy('name')->get(['id', 'name']),
        ]);
    }

    /**
     * GET /admin/pos/reports/eod-admin/{id}
     *
     * Full detail for a single submitted EoD report, including the HTML
     * sentiments, per-order notes, and order-level reconciliation data.
     */
    /**
     * The thread on a report, oldest first.
     *
     * Returned to BOTH sides. A reply the clerk cannot see is not a reply, and
     * an acknowledgement she cannot see is exactly the void the reports page
     * already was.
     */
    private function eodComments(int $reportId): array
    {
        return DB::table('eod_report_comments as c')
            ->join('users as u', 'u.id', '=', 'c.user_id')
            ->where('c.eod_report_id', $reportId)
            ->orderBy('c.id')
            ->select([
                'c.id',
                'c.body',
                'c.user_id',
                'c.created_at',
                DB::raw("TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))) as user_name"),
            ])
            ->get()
            ->map(fn ($c) => (array) $c)
            ->toArray();
    }

    /**
     * May this user take part in this report's thread?
     *
     * Either side: whoever wrote the report (so she can answer the question that
     * was asked of her) or anyone who reviews reports (pos.eod_review — the key
     * on the review screens). Deliberately not the review key alone — that
     * would let the owner ask and leave the clerk unable to answer.
     */
    private function canDiscussEodReport(?\App\Models\User $user, object $report): bool
    {
        if (!$user) {
            return false;
        }

        return (int) $report->user_id === (int) $user->id
            || ($user->can('pos.eod_review')
                && \App\Services\DataScopeResolver::allowsOutlet($user, 'pos.eod_review', (int) $report->outlet_id));
    }

    /**
     * Acknowledge a report — the countersignature, and nothing more.
     *
     * Idempotent: acknowledging twice keeps the FIRST reader and time, because
     * "who read it first" is the audit fact worth keeping, and a double-tap
     * should not quietly rewrite it.
     */
    public function acknowledgeEodReport(Request $request, int $id): JsonResponse
    {
        $report = DB::table('cash_register_eod_reports')->where('id', $id)->first();
        if (!$report) {
            return response()->json(['message' => 'Report not found.'], 404);
        }

        $user = $request->user();

        if (!\App\Services\DataScopeResolver::allowsOutlet($user, 'pos.eod_review', (int) $report->outlet_id)) {
            return response()->json(['message' => 'Report not found.'], 404);
        }

        // The author acknowledging their own report would be a meaningless tick.
        if ((int) $report->user_id === (int) $user->id) {
            return response()->json(['message' => 'You cannot acknowledge your own report.'], 422);
        }

        if ($report->acknowledged_at) {
            return response()->json([
                'message'         => 'Already acknowledged.',
                'acknowledged_at' => $report->acknowledged_at,
                'acknowledged_by' => $report->acknowledged_by,
            ], 200);
        }

        DB::table('cash_register_eod_reports')->where('id', $id)->update([
            'acknowledged_at' => now(),
            'acknowledged_by' => $user->id,
        ]);

        $name = trim(($user->first_name ?? '') . ' ' . ($user->last_name ?? '')) ?: 'An owner';
        NotificationService::eodReportReplied(
            (int) $report->user_id,
            $id,
            $name,
            (string) $report->report_date,
            '',
            true
        );

        return response()->json(['message' => 'Report acknowledged.'], 200);
    }

    /**
     * A cashier's POS orders for one end-of-day report: that outlet, that
     * cashier, that Nairobi day, voided and cancelled left out. Each order
     * carries its settled money net of refunds (SettledPayment) and whether
     * it counts as a sale (confirmed, or paid: Order::RECOGNISED_STATUSES /
     * SETTLED_PAYMENT_STATUSES). The one source for the list and the detail,
     * so the two cannot state the same day differently (F4).
     *
     * @return \Illuminate\Support\Collection<int, object>
     */
    private function eodDayOrders(object $row): \Illuminate\Support\Collection
    {
        return DB::table('orders as ord')
            ->leftJoin('payments as p', function ($j) {
                $j->on('p.order_id', '=', 'ord.id')
                  ->whereRaw(\App\Support\SettledPayment::sql('p'));
            })
            ->where('ord.outlet_id', $row->outlet_id)
            ->where('ord.created_by', $row->user_id)
            ->whereDate('ord.created_at', $row->report_date)
            ->whereNotIn('ord.status', ['voided', 'cancelled'])
            ->where('ord.order_type', 'pos')
            ->groupBy('ord.id', 'ord.order_number', 'ord.total_amount', 'ord.currency_code', 'ord.reporting_rate_to_kes',
                'ord.status', 'ord.payment_status', 'ord.customer_first_name', 'ord.customer_last_name', 'ord.created_at')
            ->orderBy('ord.created_at')
            ->select([
                'ord.id', 'ord.order_number', 'ord.total_amount', 'ord.currency_code', 'ord.reporting_rate_to_kes',
                'ord.status', 'ord.payment_status', 'ord.customer_first_name', 'ord.customer_last_name',
                DB::raw('COALESCE(SUM(' . \App\Support\PaymentCredit::netSql('p') . '), 0) as amount_paid'),   // in the order's currency
            ])
            ->get()
            ->map(function ($o) {
                $total = (float) $o->total_amount;
                $paid  = (float) $o->amount_paid;

                return (object) [
                    'id'                    => (int) $o->id,
                    'order_number'          => $o->order_number,
                    'customer_name'         => trim(($o->customer_first_name ?? '') . ' ' . ($o->customer_last_name ?? '')) ?: 'Walk-in',
                    'currency_code'         => strtoupper((string) ($o->currency_code ?: 'KES')),
                    'reporting_rate_to_kes' => $o->reporting_rate_to_kes,
                    'total_amount'          => $total,
                    'amount_paid'           => $paid,
                    'balance'               => max(0, $total - $paid),
                    'status'                => $o->status,
                    'payment_status'        => $o->payment_status,
                    'counts_as_sale'        => in_array($o->status, \App\Models\Order::RECOGNISED_STATUSES, true)
                        || in_array($o->payment_status, \App\Models\Order::SETTLED_PAYMENT_STATUSES, true),
                ];
            });
    }

    /**
     * Post a comment on a report and tell the other side.
     */
    public function addEodReportComment(Request $request, int $id): JsonResponse
    {
        $report = DB::table('cash_register_eod_reports')->where('id', $id)->first();
        if (!$report) {
            return response()->json(['message' => 'Report not found.'], 404);
        }

        $user = $request->user();
        if (!$this->canDiscussEodReport($user, $report)) {
            return response()->json(['message' => 'You cannot comment on this report.'], 403);
        }

        $validated = $request->validate([
            'body' => 'required|string|max:5000',
        ]);

        $commentId = DB::table('eod_report_comments')->insertGetId([
            'eod_report_id' => $id,
            'user_id'       => $user->id,
            'body'          => $validated['body'],
            'created_at'    => now(),
            'updated_at'    => now(),
        ]);

        $name    = trim(($user->first_name ?? '') . ' ' . ($user->last_name ?? '')) ?: 'Someone';
        $excerpt = \Illuminate\Support\Str::limit($validated['body'], 120);

        // Tell the OTHER side. When an owner comments, the clerk hears about it;
        // when the clerk answers, the owners do. Nobody is notified of their own
        // comment.
        NotificationService::eodReportReplied(
            (int) $report->user_id === (int) $user->id ? null : (int) $report->user_id,
            $id,
            $name,
            (string) $report->report_date,
            $excerpt,
            false
        );

        return response()->json([
            'message'  => 'Comment added.',
            'comments' => $this->eodComments($id),
            'id'       => $commentId,
        ], 201);
    }

    public function adminGetEodReport(Request $request, int $id): JsonResponse
    {
        $row = DB::table('cash_register_eod_reports as r')
            ->join('users as u',   'u.id', '=', 'r.user_id')
            ->join('outlets as o', 'o.id', '=', 'r.outlet_id')
            ->where('r.id', $id)
            // Same outlet boundary as the list: another outlet's report is
            // not found, rather than read by guessing its id.
            ->where(fn ($q) => \App\Services\DataScopeResolver::boundToOutlets($q, $request->user(), 'pos.eod_review', 'r.outlet_id'))
            ->select([
                'r.*',
                'o.name as outlet_name',
                DB::raw("TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))) as user_name"),
            ])
            ->first();

        if (!$row) {
            return response()->json(['message' => 'Report not found.'], 404);
        }

        $orderNotes = json_decode($row->order_notes ?? '{}', true) ?: [];
        $comments   = $this->eodComments($id);

        // The same day as the list, the email and the Slack digest
        // (eodDayOrders). Carts stay on the page with the cashier's notes but
        // out of the totals (F4, 2026-11-04).
        $day   = $this->eodDayOrders($row);
        $sales = $day->where('counts_as_sale', true)->values();

        $salesMoney   = \App\Support\MoneyByCurrency::of($sales, 'total_amount', 'currency_code', 'reporting_rate_to_kes');
        $paidMoney    = \App\Support\MoneyByCurrency::of($sales, 'amount_paid', 'currency_code', 'reporting_rate_to_kes');
        $balanceMoney = \App\Support\MoneyByCurrency::of($sales, 'balance', 'currency_code', 'reporting_rate_to_kes');

        $ordersData = $day->map(fn ($o) => [
            'id'             => $o->id,
            'order_number'   => $o->order_number,
            'customer_name'  => $o->customer_name,
            'currency_code'  => $o->currency_code,
            'total_amount'   => round($o->total_amount, 2),
            'amount_paid'    => round($o->amount_paid, 2),
            'balance'        => round($o->balance, 2),
            'status'         => $o->status,
            'payment_status' => $o->payment_status,
            'counts_as_sale' => $o->counts_as_sale,
            'eod_note'       => $orderNotes[strval($o->id)] ?? null,
        ])->values();

        return response()->json([
            'report' => [
                'id'             => $row->id,
                'report_date'    => $row->report_date,
                'submitted_at'   => $row->submitted_at,
                'outlet_id'      => $row->outlet_id,
                'outlet_name'    => $row->outlet_name,
                'user_id'        => $row->user_id,
                'user_name'      => trim($row->user_name) ?: 'Unknown',
                'sentiments'     => $row->sentiments ?? '',
                'order_notes'    => $orderNotes,
                'acknowledged_at' => $row->acknowledged_at,
                'acknowledged_by' => $row->acknowledged_by,
                'comments'        => $comments,
                'order_count'    => $sales->count(),
                'total_sales'    => round((float) $salesMoney['kes_total'], 2),
                'total_paid'     => round((float) $paidMoney['kes_total'], 2),
                'total_balance'  => round((float) $balanceMoney['kes_total'], 2),
                'sales_by_currency'   => $salesMoney['by_currency'],
                'paid_by_currency'    => $paidMoney['by_currency'],
                'balance_by_currency' => $balanceMoney['by_currency'],
                'money_basis'         => 'KES at the reporting rate',
                'orders'         => $ordersData,
            ],
        ]);
    }

    /**
     * GET /admin/pos/reports/eod-settings
     *
     * Load the EoD report delivery configuration from system_settings.
     */
    public function getEodDeliverySettings(Request $request): JsonResponse
    {
        $raw = DB::table('system_settings')
            ->where('key', 'eod_delivery')
            ->value('value');

        $defaults = [
            'email_enabled'    => false,
            'email_recipients' => '',
            'email_frequency'  => 'daily',
            'email_time'       => '21:00',
            'slack_enabled'    => false,
            'slack_webhook'    => '',
            'slack_frequency'  => 'daily',
            'slack_time'       => '21:00',
            'outlet_ids'       => [],
        ];

        $settings = $raw ? array_merge($defaults, json_decode($raw, true) ?: []) : $defaults;

        return response()->json(['settings' => $settings]);
    }

    /**
     * POST /admin/pos/reports/eod-settings
     *
     * Persist EoD delivery configuration to system_settings.
     */
    public function saveEodDeliverySettings(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'email_enabled'    => 'boolean',
            'email_recipients' => 'nullable|string|max:2000',
            'email_frequency'  => 'in:daily,weekly,off',
            'email_time'       => ['nullable', 'regex:/^\d{2}:\d{2}$/'],
            'slack_enabled'    => 'boolean',
            'slack_webhook'    => 'nullable|url|max:500',
            'slack_frequency'  => 'in:daily,weekly,off',
            'slack_time'       => ['nullable', 'regex:/^\d{2}:\d{2}$/'],
            'whatsapp_enabled'    => 'boolean',
            'whatsapp_recipients' => 'nullable|string|max:500',
            'outlet_ids'       => 'nullable|array',
            'outlet_ids.*'     => 'integer|exists:outlets,id',
        ]);

        $payload = json_encode($validated);

        DB::table('system_settings')->upsert(
            [
                'key'        => 'eod_delivery',
                'value'      => $payload,
                'updated_at' => now(),
            ],
            ['key'],
            ['value', 'updated_at'],
        );

        try {
            ActivityLogService::log('eod_delivery_settings_updated', null, [
                'email_enabled' => $validated['email_enabled'] ?? false,
                'slack_enabled' => $validated['slack_enabled'] ?? false,
            ]);
        } catch (\Exception) {}

        return response()->json(['message' => 'EoD delivery settings saved.']);
    }

    /**
     * POST /admin/pos/reports/eod-settings/test
     *
     * Fire a one-off test delivery using the currently saved settings.
     * Sends today's (or most recent) consolidated EoD report.
     */
    public function testEodDelivery(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'channel'          => 'required|in:email,slack,whatsapp',
            // Optional overrides from the live form — allows "Send test" to work
            // without requiring a prior "Save Settings" click.
            'email_recipients' => 'nullable|string|max:2000',
            'slack_webhook'    => 'nullable|url|max:500',
            'whatsapp_recipients' => 'nullable|string|max:500',
        ]);

        $raw = DB::table('system_settings')
            ->where('key', 'eod_delivery')
            ->value('value');

        $settings = $raw ? (json_decode($raw, true) ?: []) : [];

        if ($validated['channel'] === 'email') {
            // Live form value takes precedence; fall back to saved DB value
            $rawRecipients = $validated['email_recipients']
                ?? $settings['email_recipients']
                ?? '';

            $recipients = array_filter(
                array_map('trim', explode(',', $rawRecipients)),
                fn ($e) => filter_var($e, FILTER_VALIDATE_EMAIL)
            );
            if (empty($recipients)) {
                return response()->json(['message' => 'No valid email recipients configured.'], 422);
            }
            // Dispatch the mailable via a queued job so the response is instant
            dispatch(new \App\Jobs\SendEodReportEmail(
                array_values($recipients),
                today()->toDateString(),
                $settings['outlet_ids'] ?? []
            ))->onQueue('default');
        } elseif ($validated['channel'] === 'whatsapp') {
            if (!\App\Services\WhatsAppService::configured()) {
                return response()->json(['message' => 'WhatsApp is not configured on the server (WABA_TOKEN / WABA_PHONE_NUMBER_ID).'], 422);
            }
            $rawNumbers = $validated['whatsapp_recipients']
                ?? $settings['whatsapp_recipients']
                ?? '';
            $numbers = array_values(array_filter(array_map('trim', preg_split('/[\s,;]+/', $rawNumbers))));
            if (empty($numbers)) {
                return response()->json(['message' => 'No WhatsApp numbers configured.'], 422);
            }
            $sent = 0;
            foreach ($numbers as $n) {
                $sent += \App\Services\WhatsAppService::send($n, "*Sonalux test message* — WhatsApp delivery is working. The morning brief will arrive here at 07:30.") ? 1 : 0;
            }
            if ($sent === 0) {
                return response()->json(['message' => 'WhatsApp send failed — check the server log (recipients may be outside the 24h window).'], 422);
            }
            return response()->json(['message' => "Test sent to {$sent} WhatsApp number" . ($sent > 1 ? 's' : '') . '.']);
        } else {
            // Live form value takes precedence; fall back to saved DB value
            $webhook = trim($validated['slack_webhook'] ?? $settings['slack_webhook'] ?? '');
            if (empty($webhook)) {
                return response()->json(['message' => 'No Slack webhook URL configured.'], 422);
            }
            dispatch(new \App\Jobs\SendEodReportSlack(
                $webhook,
                today()->toDateString(),
                $settings['outlet_ids'] ?? []
            ))->onQueue('default');
        }

        return response()->json(['message' => 'Test delivery queued.']);
    }

    /**
     * GET /admin/pos/outstanding-balances
     * POS orders that are part-paid (deposit/partial) with money still owed —
     * the receivables list. Balance = total − net collected (net of refunds).
     */
    public function outstandingBalances(Request $request): JsonResponse
    {
        $request->validate(['start_date' => 'nullable|date_format:Y-m-d', 'end_date' => 'nullable|date_format:Y-m-d']);
        $query = Order::with(['outlet:id,name'])
            ->where('order_type', 'pos')
            ->whereIn('payment_status', ['partial', 'deposit']);

        if ($request->filled('outlet_id')) {
            $query->where('outlet_id', (int) $request->outlet_id);
        }
        if ($request->filled('start_date')) $query->whereDate('orders.created_at', '>=', $request->input('start_date'));
        if ($request->filled('end_date')) $query->whereDate('orders.created_at', '<=', $request->input('end_date'));

        if ($request->filled('search')) {
            $term = trim((string) $request->input('search'));
            if ($term !== '') {
                $user = $request->user();
                $maySeeOrders = $user?->can('orders.view') ?? false;
                $visible = \App\Support\SalesSearch::contactsVisible($user, 'receivables.view')
                    && (!$maySeeOrders || \App\Support\SalesSearch::contactsVisible($user, 'orders.view'));
                $contacts = $visible && \App\Support\SalesSearch::contactsAllowed($user, 'receivables.view', $term);
                if (!$contacts && \App\Support\SalesSearch::isContactTerm($term)) {
                    $query->whereRaw('1 = 0');
                } else {
                    $like = \App\Support\CustomerSearch::contains($term);
                    $phone = $contacts ? \App\Support\CustomerSearch::wholePhone($term) : null;
                    $related = $maySeeOrders ? \App\Support\SalesSearch::orders(Order::query()->select('orders.id'), $term, $user, $visible) : null;
                    $query->where(function ($q) use ($like, $contacts, $visible, $phone, $related, $term) {
                        \App\Support\SalesSearch::matchText($q, 'orders.order_number', $like, $visible);
                        \App\Support\SalesSearch::matchText($q, 'orders.customer_first_name', $like, $visible, true);
                        \App\Support\SalesSearch::matchText($q, 'orders.customer_last_name', $like, $visible, true);
                        \App\Support\SalesSearch::matchFullName($q, 'orders', $like, $visible);
                        if ($contacts) {
                            $q->orWhere('orders.customer_email', 'ILIKE', $like)->orWhere('orders.customer_phone', 'ILIKE', $like);
                            \App\Support\SalesSearch::orWherePhoneFragment($q, 'orders.customer_phone', $term);
                            if ($phone !== null) $q->orWhereRaw('normalize_phone(orders.customer_phone) = normalize_phone(?)', [$phone]);
                        }
                        if ($related !== null) $q->orWhereIn('orders.id', $related);
                    });
                }
            }
        }

        $orders = $query->orderBy('created_at', 'desc')->paginate((int) $request->get('per_page', 20));

        $orders->getCollection()->transform(function (Order $o) {
            $paid = $o->totalPaid();

            return [
                'id'               => $o->id,
                'order_number'     => $o->order_number,
                'customer_name'    => trim(($o->customer_first_name ?? '') . ' ' . ($o->customer_last_name ?? '')) ?: null,
                'customer_phone'   => $o->customer_phone,
                'outlet_name'      => $o->outlet?->name,
                'payment_status'   => $o->payment_status,
                'currency_code'    => $o->currency_code,
                'total_amount'     => (float) $o->total_amount,
                'amount_paid'      => round($paid, 2),
                'balance'          => round(max(0, (float) $o->total_amount - $paid), 2),
                'balance_due_date' => $o->balance_due_date?->toDateString(),
                'created_at'       => $o->created_at?->toIso8601String(),
            ];
        });

        return response()->json($orders);
    }

    public function dailySummary(Request $request): JsonResponse
    {
        $validated = $request->validate([
            'outlet_id' => 'required|exists:outlets,id',
            'date'      => 'nullable|date',
        ]);

        $outletId = (int) $validated['outlet_id'];
        $date     = $validated['date'] ?? today()->toDateString();

        $this->authoriseOutletAccess($request->user(), $outletId);

        $viewer = $request->user();

        // The figures below are bounded to the caller — a cashier's day is her
        // own takings, which is what #291 restored. That makes the VIEWER part
        // of the answer, so it has to be part of the key. Keyed on outlet and
        // date alone, whoever asked first decided what everyone else saw for
        // the rest of the TTL: a cashier arriving after a manager was served
        // the whole shop's takings out of the cache, and a manager arriving
        // after a cashier was told the shop had taken her figure and no more.
        $ttl     = ($date < today()->toDateString()) ? 3600 : 60;
        $summary = Cache::remember("pos_daily_{$outletId}_{$date}_v{$viewer->id}", $ttl, function () use ($outletId, $date, $viewer) {

            // The day's sales on the money rules (Step 5): confirmed-or-paid
            // till orders made on the Nairobi business date, each in its own
            // currency, stated in KES at the order's own reporting rate.
            // Nothing is added across currencies; `by_currency` carries each
            // currency's native figure and `unconverted` names any the books
            // cannot convert.
            $tz       = config('app.timezone');
            $dayStart = \Carbon\Carbon::parse($date, $tz)->startOfDay();
            $dayEnd   = \Carbon\Carbon::parse($date, $tz)->endOfDay();
            $sales     = Order::where('outlet_id', $outletId)
                ->where('order_type', 'pos')
                ->whereBetween('created_at', [$dayStart, $dayEnd])
                ->get();

            $completed  = $sales->filter(fn ($o) => !in_array($o->status, Order::DEAD_STATUSES, true)
                && (in_array($o->status, Order::RECOGNISED_STATUSES, true) || in_array($o->payment_status, Order::SETTLED_PAYMENT_STATUSES, true)));
            $kesOf      = fn ($o) => \App\Support\MoneyByCurrency::toKes((float) $o->total_amount, (string) ($o->currency_code ?: 'KES'),
                $o->reporting_rate_to_kes === null ? null : (float) $o->reporting_rate_to_kes);
            $kesSum     = fn ($rows) => round((float) $rows->sum(fn ($o) => $kesOf($o) ?? 0.0), 2);
            $money      = \App\Support\MoneyByCurrency::of($completed, 'total_amount', 'currency_code', 'reporting_rate_to_kes');
            $totalSales = $money['kes_total'];
            $count      = $completed->count();

            $returnRows = OrderReturn::with('order:id,currency_code,reporting_rate_to_kes')
                ->whereHas('order', fn ($q) => $q->where('outlet_id', $outletId))
                // Money that actually went back: every refund path (till,
                // admin, Livewire) stamps refunded_at when it pays out. A
                // requested or rejected return is not a return of money.
                ->whereNotNull('refunded_at')
                ->whereBetween('refunded_at', [$dayStart, $dayEnd])
                ->get();
            $returnsMoney = \App\Support\MoneyByCurrency::of(
                $returnRows->map(fn ($r) => ['refund_amount' => (float) $r->refund_amount, 'currency_code' => $r->order?->currency_code ?: 'KES', 'reporting_rate_to_kes' => $r->order?->reporting_rate_to_kes]),
                'refund_amount', 'currency_code', 'reporting_rate_to_kes');
            $returns = $returnsMoney['kes_total'];

            // Hourly breakdown (KES)
            $hourly = $completed
                ->groupBy(fn ($s) => (int) $s->created_at->setTimezone($tz)->format('H'))
                ->map(fn ($group, $hour) => [
                    'hour'         => $hour,
                    'sales'        => $kesSum($group),
                    'transactions' => $group->count(),
                ])
                ->values()->toArray();

            // Top products. This one is a RAW join, so the global scope that
            // bounds $sales above never reaches it — the totals were the
            // caller's own while the best-sellers beneath them were the whole
            // outlet's. Bound it by hand, the same way #290 bound the other
            // raw queries a cashier can reach.
            $topProductsQuery = DB::table('order_items')
                ->join('orders', 'order_items.order_id', '=', 'orders.id')
                ->where('orders.outlet_id', $outletId)
                ->where('orders.order_type', 'pos')
                ->whereDate('orders.created_at', $date)
                ->whereNotIn('orders.status', ['voided', 'cancelled']);

            $this->constrainToViewer($topProductsQuery, $viewer, 'orders');

            $topProducts = $topProductsQuery
                ->whereRaw(\App\Support\ReportingCurrency::convertibleFilter('orders.currency_code'))
                ->selectRaw('order_items.product_name, SUM(order_items.quantity) as qty, SUM(' . \App\Support\ReportingCurrency::kes('order_items.total_price', 'orders.currency_code') . ') as revenue')
                ->groupBy('order_items.product_name')
                ->orderByDesc('revenue')
                ->limit(10)
                ->get()
                ->map(fn ($r) => ['name' => $r->product_name, 'qty' => (int) $r->qty, 'revenue' => round($r->revenue, 2)])
                ->toArray();

            return [
                'date'               => $date,
                'money_basis'        => 'KES at the reporting rate; confirmed or paid till sales by order date',
                'total_sales'        => round($totalSales, 2),
                'by_currency'        => $money['by_currency'],
                'unconverted'        => $money['unconverted'],
                'total_transactions' => $count,
                'total_returns'      => round((float) $returns, 2),
                'returns_by_currency'=> $returnsMoney['by_currency'],
                'net_sales'          => round($totalSales - (float) $returns, 2),
                'cash_sales'         => $kesSum($completed->where('payment_method', 'cash')),
                'mpesa_sales'        => $kesSum($completed->where('payment_method', 'mpesa')),
                'card_sales'         => $kesSum($completed->where('payment_method', 'card')),
                'other_sales'        => $kesSum($completed->whereNotIn('payment_method', ['cash', 'mpesa', 'card'])),
                'average_transaction'=> $count > 0 ? round($totalSales / $count, 2) : 0,
                'hourly_breakdown'   => $hourly,
                'top_products'       => $topProducts,
            ];
        });

        return response()->json(['summary' => $summary]);
    }

    // --- Private helpers ------------------------------------------------------

    /**
     * Not limited to assigned outlets at the till: outlets.all_access (admin,
     * and super_admin by bypass). A permission since 4D, where it was the role
     * names — so a role granted it, or a role edited to lose it, behaves as
     * the Roles screen says. Outlet scope only; discounts never read this.
     */
    private function isAdminUser($user): bool
    {
        return $user->can('outlets.all_access');
    }

    /**
     * Load a POS sale, or explain why this cashier cannot act on it.
     *
     * With pos_clerk scoped to `own`, a plain findOrFail() on a colleague's
     * sale answers 404 — while the customer is standing there holding the
     * receipt. "Not found" is both untrue and unactionable. This tells the
     * cashier what actually happened and what to do about it.
     *
     * Balance collection and returns against another cashier's sale are a
     * supervisor's job by decision, not by accident.
     */
    private function findPosSaleForAction(int $id): Order
    {
        $visible = Order::with('items')->where('order_type', 'pos')->find($id);

        if ($visible) {
            return $visible;
        }

        $exists = Order::withoutViewerScope()
            ->where('order_type', 'pos')
            ->whereKey($id)
            ->exists();

        if ($exists) {
            abort(403, 'This sale is not one of yours. A supervisor has to take a payment or process a return against it.');
        }

        abort(404, 'Sale not found.');
    }

    /**
     * 403 unless the caller may act at this outlet.
     *
     * An EMPTY assignment means NOTHING, never everything. The guard used to
     * read `$assigned->isNotEmpty() && !$assigned->contains(...)`, so a
     * non-admin with no outlet attached passed every check at every outlet
     * rather than failing them all — the fall-open that ScopesToAssignedOutlets
     * documents avoiding, in the same codebase:
     *
     *   "An EMPTY assignment array means 'nothing', never 'everything'. A
     *    manager who has not been attached to an outlet must not fall open to
     *    the whole group."
     *
     * Admins are unaffected: isAdminUser() returns before any of this.
     */
    private function authoriseOutletAccess($user, int $outletId): void
    {
        if ($this->isAdminUser($user)) {
            return;
        }

        $assigned = $user->outlets()->pluck('outlets.id');

        if ($assigned->isEmpty()) {
            // Told apart from "wrong outlet" so the remedy is obvious to
            // whoever reads it: this is a setup gap, not a refusal.
            abort(403, 'Your account is not assigned to an outlet. Ask an administrator to assign one before using the till.');
        }

        if (!$assigned->contains($outletId)) {
            abort(403, 'You do not have access to this outlet.');
        }
    }


    /**
     * A till prices its own lines (the cashier's price stands), so on a sale
     * in a currency other than the outlet's every line must say which
     * currency its price is in, and it must be the sale's. Otherwise a
     * shilling price is charged as dollars: a KES 2,500 dress billed USD
     * 2,500 (found 2026-11-05 on the native apps, which priced in shillings;
     * the console could leave a stale price when a cart's repricing failed).
     * A client that does not state it is refused on such a sale, never
     * trusted; a sale in the outlet's own currency is unaffected.
     */
    private function refuseLinesPricedInAnotherCurrency(array $validated, string $currency, Outlet $outlet): ?JsonResponse
    {
        $currency = strtoupper($currency);
        if ($currency === strtoupper($this->resolveCurrency($outlet))) {
            return null;
        }

        $wrong = [];
        foreach (['items', 'production_items'] as $key) {
            foreach ($validated[$key] ?? [] as $line) {
                if (!array_key_exists('unit_price', $line) || $line['unit_price'] === null) {
                    continue;   // a made-to-order line without a price is priced by the hub
                }
                if (strtoupper((string) ($line['price_currency'] ?? '')) !== $currency) {
                    $wrong[] = $line;
                }
            }
        }
        if ($wrong === []) {
            return null;
        }

        return response()->json([
            'message'       => "This sale is billed in {$currency}, but some prices in the cart are not in {$currency}. Remove those items and add them again so their {$currency} prices load. If the app cannot sell in {$currency}, update it or use the console.",
            'reason'        => 'prices_not_in_sale_currency',
            'currency_code' => $currency,
            'lines'         => count($wrong),
        ], 422);
    }

    /**
     * Resolve the currency code for an outlet.
     * The outlets table does not have a currency_code column;
     * we derive it from country_code instead.
     */
    private function resolveCurrency(Outlet $outlet): string
    {
        // Only a currency the books can state in shillings (SellableCurrency).
        return \App\Support\SellableCurrency::forOutlet($outlet);
    }

    /**
     * The shipping charge for a sale, in the sale's currency. A chosen method
     * is priced on the server (ShippingFee: the KES fee converted at the
     * pricing rate); only a sale with no method takes the typed figure.
     */
    private function shippingFeeFor(array $validated, string $currency, float $goodsTotal): float
    {
        if (!empty($validated['shipping_method_id'])) {
            $method = \App\Models\ShippingMethod::find($validated['shipping_method_id']);
            if ($method) {
                return \App\Support\ShippingFee::inCurrency($method, $goodsTotal, $currency);
            }
        }

        return \App\Support\CustomerMoney::whole((float) ($validated['shipping_amount'] ?? 0));
    }

    /** Resolve newly selected sheets while holding product locks until commit. */
    private function resolveNewMeasurementProfiles(array &$items): void
    {
        $ids = collect($items)->filter(fn ($i) => !empty($i['measurement_profile']))
            ->pluck('product_id')->map(fn ($id) => (int) $id)->unique()->sort()->values();
        $products = Product::whereIn('id', $ids)->orderBy('id')->lockForUpdate()->get()->keyBy('id');
        foreach ($items as &$item) {
            $profile = $item['measurement_profile'] ?? null;
            if (!$profile) {
                if (!empty($item['measurement_profile_version'])) abort(422, 'Choose a measurement sheet.');
                continue;
            }
            if (empty($item['measurement_profile_version'])) abort(422, 'Reload the selected measurement sheet.');
            $product = $products->get((int) $item['product_id']);
            if (!$product) abort(422, 'The selected product is no longer available.');
            if (!empty($item['variant_id']) && (int) ProductVariant::whereKey($item['variant_id'])->value('product_id') !== (int) $product->id) {
                abort(422, 'The selected option does not belong to this product.');
            }
            $result = \App\Support\MeasurementProfiles::snapshot($product, $profile, $item['measurement_profile_version'], $item['measurement_values'] ?? []);
            if (isset($result['error'])) abort($result['status'], $result['error']);
            $item['measurement_values'] = $result['values'];
            $item['_measurement_profile_snapshot'] = $result['snapshot'];
        }
        unset($item);
    }

    /**
     * An existing pending order may already have a workshop job. Keep every
     * profiled line in place and allow unrelated edits only when the captured
     * measurements and job are unchanged. Adding, deleting or amending such a
     * line requires a separately supported production amendment.
     *
     * @return array<int, OrderItem> keyed by the incoming production-item index
     */
    private function preserveProfiledPendingLines(Order $order, array $items): array
    {
        $old = OrderItem::where('order_id', $order->id)->orderBy('id')->lockForUpdate()->get();
        $profiled = $old->filter(fn ($item) => $item->measurement_profile_snapshot !== null)->keyBy('id');
        $seen = [];
        $keep = [];
        $normalize = function ($values): array {
            if (is_string($values)) $values = json_decode($values, true);
            if (!is_array($values)) return [];
            ksort($values);
            return $values;
        };
        foreach ($items as $idx => $incoming) {
            $profile = $incoming['measurement_profile'] ?? null;
            $source = (int) ($incoming['source_order_item_id'] ?? 0);
            if (!$profile) {
                if (!empty($incoming['measurement_profile_version']) || ($source && $profiled->has($source))) {
                    abort(409, 'A saved measurement sheet must be preserved. Open a production amendment to change it.');
                }
                continue;
            }
            $line = $profiled->get($source);
            if (!$line || isset($seen[$source])) abort(409, 'Adding or changing a measurement sheet on a saved order needs a production amendment.');
            $snapshot = $line->measurement_profile_snapshot;
            $values = $incoming['measurement_values'] ?? [];
            foreach ($values as $name => $_) {
                if (\App\Support\MeasurementProfiles::reservedName((string) $name)) abort(422, 'The sheet selection is not a measurement.');
            }
            $values['gender'] = $profile;
            $job = $line->production_order_id ? ProductionOrder::whereKey($line->production_order_id)->lockForUpdate()->first() : null;
            $oldNote = str_contains($line->notes ?? '', '|') ? substr($line->notes, strpos($line->notes, '|') + 1) : '';
            if (($snapshot['profile'] ?? null) !== $profile
                || ($snapshot['version'] ?? null) !== ($incoming['measurement_profile_version'] ?? null)
                || (int) $line->product_id !== (int) $incoming['product_id']
                || (int) ($line->product_variant_id ?? 0) !== (int) ($incoming['variant_id'] ?? 0)
                || (int) $line->quantity !== (int) $incoming['quantity']
                || (string) ($incoming['production_notes'] ?? '') !== $oldNote
                || $normalize($line->measurement_values) !== $normalize($values)
                || !$job || (int) $job->customer_order_id !== (int) $order->id
                || (int) $job->order_item_id !== (int) $line->id
                || (int) $job->product_id !== (int) $line->product_id
                || (int) ($job->product_variant_id ?? 0) !== (int) ($line->product_variant_id ?? 0)
                || (int) $job->quantity !== (int) $line->quantity
                || $normalize($job->measurements) !== $normalize($line->measurement_values)) {
                abort(409, 'This saved measurement or workshop job changed. Use a production amendment.');
            }
            $seen[$source] = true;
            $keep[$idx] = $line;
        }
        if (count($seen) !== $profiled->count()) abort(409, 'Removing a saved measurement sheet needs a production amendment.');
        return $keep;
    }

    private function generateUniqueOrderNumber(string $prefix): string
    {
        do {
            $number = $prefix . strtoupper(Str::random(5));
        } while (Order::withoutViewerScope()->where('order_number', $number)->exists());
        return $number;
    }

    private function transformProduct(Product $product, int $outletId, string $currency = 'KES'): array
    {
        $translation = $product->translations->firstWhere('language_code', 'en')
            ?? $product->translations->first();
        $primaryImage = $product->images->first();

        $measurements = $product->measurements ?? [];

        return [
            'id'           => $product->id,
            'name'         => $translation?->name ?? $product->sku,
            'sku'          => $product->sku,
            'is_producible'=> (bool) $product->is_producible,
            'measurements' => $measurements,
            'measurement_profiles' => $product->measurement_profiles,
            'measurement_profile_versions' => \App\Support\MeasurementProfiles::versions($product->measurement_profiles),
            'category'     => $product->category
                ? ['id' => $product->category->id, 'name' => $product->category->name_en]
                : null,
            'image_url' => $primaryImage?->thumbnail_url ?? $primaryImage?->image_url,
            // ── Simple product fallback ──────────────────────────────────────────
            // If the product has no variants (product_type = 'simple'), synthesise
            // a single virtual variant from the product-level price and inventory
            // so the POS frontend always has at least one variant to render.
            'variants'  => $product->variants->isEmpty()
                ? (function () use ($product, $outletId, $currency): \Illuminate\Support\Collection {
                    // Resolve product-level inventory
                    $candidates = collect([
                        $product->inventoryItems->first(),
                        $product->warehouseInventoryItems->first(),
                    ])->filter();
                    $inventory  = $candidates->sortByDesc(fn ($i) => $i->quantity_available)->first();
                    $available  = $inventory ? $inventory->quantity_available : 0;

                    // Product-level price in the asked-for currency. Null means
                    // the hub cannot express this product in that currency — the
                    // POS says so rather than quoting the base-currency figure.
                    $priced = CurrencyPricing::priceIn(
                        $product->prices->whereNull('product_variant_id'),
                        $currency
                    );

                    $taxRateDecimal = TaxCalculationService::rateForProduct($product->id);

                    return collect([[
                        'id'                => null,  // virtual — no real variant ID for simple products
                        'sku'               => $product->sku,
                        'variant_name'      => $product->translations->first()?->name ?? $product->sku,
                        'attributes'        => [],
                        'price'             => $priced['regular_price'] ?? null,
                        'sale_price'        => $priced['sale_price']    ?? null,
                        'price_unavailable' => $priced === null,
                        'currency'          => $currency,
                        'stock'             => $available,
                        'is_default'        => true,
                        'tax_rate'          => round($taxRateDecimal * 100, 4),
                        'tax_name'          => TaxCalculationService::rateLabelForProduct($product->id) ?: null,
                    ]]);
                })()
                : $product->variants->map(function (ProductVariant $v) use ($outletId, $product, $currency) {
                // Collect all candidate inventory rows and pick the one with the
                // highest available quantity.
                $candidates = collect([
                    // 1. Variant-specific outlet row
                    $v->inventoryItems->first(),
                    // 2. Variant-specific warehouse row (outlet_id IS NULL)
                    $v->warehouseInventoryItems->first(),
                    // 3. Product-level outlet row (no variant)
                    $product->inventoryItems
                        ->where('outlet_id', $outletId)
                        ->whereNull('product_variant_id')
                        ->first(),
                    // 4. Product-level warehouse row
                    $product->warehouseInventoryItems
                        ->whereNull('product_variant_id')
                        ->first(),
                ])->filter();

                $inventory = $candidates->sortByDesc(fn ($i) => $i->quantity_available)->first();
                $available = $inventory ? $inventory->quantity_available : 0;

                // ── Price resolution ─────────────────────────────────────────
                // The variant's own row for this currency, else the base row
                // converted at the configured rate. Null when neither exists:
                // quoting a KES figure as USD is how orders got mispriced, so
                // the tile carries "no price" and the cashier cannot sell it
                // until the shop sets one.
                $priced = CurrencyPricing::priceIn($v->prices, $currency, $product->id, $v->id);

                $taxRateDecimal = TaxCalculationService::rateForProduct($product->id);

                return [
                    'id'                => $v->id,
                    'sku'               => $v->sku,
                    'variant_name'      => $v->variant_name,
                    'attributes'        => $v->attributes ?? [],
                    'price'             => $priced['regular_price'] ?? null,
                    'sale_price'        => $priced['sale_price']    ?? null,
                    'price_unavailable' => $priced === null,
                    'currency'          => $currency,
                    'stock'             => $available,
                    'is_default'        => (bool) $v->is_default,
                    'tax_rate'          => round($taxRateDecimal * 100, 4),
                    'tax_name'          => TaxCalculationService::rateLabelForProduct($product->id) ?: null,
                ];
            })->values(),
        ];
    }

    /**
     * The till as the POS screens have always read it, plus its lifecycle
     * stage. Blind to its own operator until finalized (Phase 4B): the
     * expected figure, the variance and every sales total that adds up to
     * them are left out entirely — not zeroed, absent — so nothing on the
     * terminal can show or derive what the drawer "should" hold.
     */
    private function transformRegister(CashRegister $r, ?\App\Models\User $viewer = null): array
    {
        $openedByName = $r->openedBy
            ? trim($r->openedBy->first_name . ' ' . $r->openedBy->last_name) : null;
        $closedByName = $r->closedBy
            ? trim($r->closedBy->first_name . ' ' . $r->closedBy->last_name) : null;

        $blind = \App\Services\Tills\TillPresenter::isBlindFor($r, $viewer);
        // One entry per currency the till holds (Step 2), home first; the
        // blind rule applies to each exactly as to the till's own figures.
        $balances = $r->balances()->get()->map(fn (\App\Models\CashRegisterBalance $b) => [
            'currency_code' => strtoupper((string) $b->currency_code),
            'is_home'       => (bool) $b->is_home,
            'opening_cash'  => (float) ($b->opening_balance ?? 0),
            'counted_cash'  => $r->status === 'open' || $b->actual_cash === null ? null : (float) $b->actual_cash,
        ] + ($blind ? [] : [
            'expected_cash'     => (float) ($b->expected_cash_at_count ?? $b->expected_cash ?? 0),
            'total_sales'       => (float) ($b->total_sales ?? 0),
            'total_cash_sales'  => (float) ($b->total_cash_sales ?? 0),
            'total_card_sales'  => (float) ($b->total_card_sales ?? 0),
            'total_mpesa_sales' => (float) ($b->total_mpesa_sales ?? 0),
            'total_refunds'     => (float) ($b->total_refunds ?? 0),
            'variance'          => $b->variance !== null ? (float) $b->variance : null,
        ]))->values()->all();

        $base = [
            'id'                => $r->id,
            'outlet_id'         => $r->outlet_id,
            'opened_by'         => $openedByName,
            'closed_by'         => $closedByName,
            'currency_code'     => $r->homeCurrency(),
            'balances'          => $balances,
            'opening_cash'      => (float) ($r->opening_balance ?? 0),
            'closing_cash'      => $r->status !== 'open' && $r->closing_balance !== null ? (float) $r->closing_balance : null,
            'transaction_count' => (int) ($r->transaction_count ?? 0),
            'status'            => $r->status,
            'stage'             => \App\Services\Tills\TillPresenter::stage($r),
            'legacy'            => $r->lifecycle_version === null,
            'notes'             => $r->opening_notes,
            'opened_at'         => $r->opened_at instanceof \Carbon\Carbon
                ? $r->opened_at->toIso8601String()
                : (string) $r->opened_at,
            'closed_at'         => $r->closed_at instanceof \Carbon\Carbon
                ? $r->closed_at->toIso8601String()
                : (string) ($r->closed_at ?? ''),
            'finalized_at'      => $r->finalized_at?->toIso8601String(),
        ];

        if ($blind) {
            return $base + ['blind' => true];
        }

        return $base + [
            'blind'             => false,
            'expected_cash'     => (float) ($r->expected_cash_at_count ?? $r->expected_cash ?? $r->opening_balance ?? 0),
            'total_sales'       => (float) ($r->total_sales ?? 0),
            'total_cash_sales'  => (float) ($r->total_cash_sales ?? 0),
            'total_card_sales'  => (float) ($r->total_card_sales ?? 0),
            'total_mpesa_sales' => (float) ($r->total_mpesa_sales ?? 0),
            'total_refunds'     => (float) ($r->total_refunds ?? 0),
            'variance'          => $r->variance !== null ? (float) $r->variance : null,
        ];
    }

    /**
     * GET /admin/pos/pending-order/open?outlet_id=X
     *
     * Returns the most recent unpaid pending POS order for the given outlet
     * that was created by the authenticated user, or null if none exists.
     * Used on POS mount to allow the cashier to resume an interrupted sale
     * without creating a duplicate order.
     */
    public function getOpenPendingOrder(Request $request): JsonResponse
    {
        $outletId = (int) $request->query('outlet_id');
        if (!$outletId) {
            return response()->json(null, 200);
        }

        $this->authoriseOutletAccess($request->user(), $outletId);

        $order = Order::with(['items', 'payments'])  // FIX 6: payments now eager-loaded
            ->where('order_type', 'pos')
            ->where('outlet_id', $outletId)
            ->where('created_by', $request->user()->id)
            ->where('status', 'pending')
            ->where('payment_status', 'pending')
            ->latest()
            ->first();

        if (!$order) {
            return response()->json(null, 200);
        }

        return response()->json([
            'order_id'     => $order->id,
            'order_number' => $order->order_number,
            'total_amount' => (float) $order->total_amount,
            'currency_code'=> $order->currency_code,
            'order'        => $this->transformSaleOrder($order),
        ], 200);
    }

    // ── Two-step POS checkout ─────────────────────────────────────────────────

    /**
     * PATCH /admin/pos/pending-order/{id}
     *
     * Updates an existing pending (unpaid) POS order — items, quantities,
     * discounts, shipping, and customer — without creating a new order.
     * Used when the cashier resumes an order from the sales history drawer
     * and then makes changes (add/remove items, apply discount, attach customer).
     *
     * Stock is reconciled: previously reserved stock is returned, new stock
     * is deducted. Returns the same shape as createPendingOrder.
     */
    public function updatePendingOrder(Request $request, int $id): JsonResponse
    {
        $order = Order::with(['items'])->where('order_type', 'pos')->findOrFail($id);
        $this->authoriseOutletAccess($request->user(), $order->outlet_id);

        if (!in_array($order->status, ['pending']) || $order->payment_status !== 'pending') {
            return response()->json([
                'message' => 'Only unpaid pending POS orders can be updated.',
            ], 422);
        }

        $this->restoreMaskedContacts($request, $order);
        $validated = $request->validate([
            'customer_id'                          => 'nullable|exists:customers,id',
            'customer_first_name'                  => 'nullable|string|max:255',
            'customer_last_name'                   => 'nullable|string|max:255',
            'customer_phone'                       => ['nullable', 'string', 'max:30', $this->customerPhoneRule($request, $order->customer_phone)],
            'customer_email'                       => 'nullable|email|max:255',
            'new_customer'                         => 'nullable|array',
            'new_customer.first_name'              => 'required_with:new_customer|string|max:100',
            'new_customer.last_name'               => 'nullable|string|max:100',
            'new_customer.phone'                   => ['required_with:new_customer', 'string', 'max:30', new \App\Rules\CustomerPhone()],
            'new_customer.email'                   => 'nullable|email|max:255',
            'new_customer.company'                 => 'nullable|string|max:255',
            // Country drives currency for international POS orders
            'customer_country_code'                => 'nullable|string|size:2',
            // The customer's choice of currency abroad (USD, rand, …) and, for KES abroad, why.
            'currency_code'                        => 'nullable|string|size:3',
            'currency_reason'                      => 'nullable|string|max:300',
            'items'                                => 'nullable|array',
            'items.*.variant_id'                   => 'nullable|exists:product_variants,id',
            'items.*.product_id'                   => 'nullable|exists:products,id',
            'items.*.quantity'                     => 'required|integer|min:1',
            'items.*.unit_price'                   => 'required|numeric|min:0',
            'items.*.price_currency'               => 'nullable|string|size:3',
            'items.*.discount_type'                => 'nullable|in:none,flat,percent',
            'items.*.discount_value'               => 'nullable|numeric|min:0',
            'cart_discount_type'                   => 'nullable|in:none,flat,percent',
            'cart_discount_value'                  => 'nullable|numeric|min:0',
            'shipping_amount'                      => 'nullable|numeric|min:0',
            'shipping_method_id'                   => 'nullable|exists:shipping_methods,id',
            'notes'                                => 'nullable|string|max:1000',
            'production_items'                     => 'nullable|array',
            'production_items.*.variant_id'        => 'nullable|exists:product_variants,id',
            'production_items.*.product_id'        => 'required_with:production_items|exists:products,id',
            'production_items.*.quantity'          => 'required_with:production_items|integer|min:1',
            'production_items.*.unit_price'        => 'nullable|numeric|min:0',
            'production_items.*.price_currency'    => 'nullable|string|size:3',
            'production_items.*.production_notes'  => 'nullable|string|max:1000',
            // FIX 4: accept structured measurement values per MTO item
            'production_items.*.measurement_values' => 'nullable|array',
            'production_items.*.measurement_profile' => 'nullable|in:men,ladies',
            'production_items.*.measurement_profile_version' => 'nullable|string|regex:/^[a-f0-9]{64}$/',
            'production_items.*.source_order_item_id' => 'nullable|integer',
        ]);

        $outletId     = $order->outlet_id;
        $taxInclusive = TaxCalculationService::isTaxInclusive();

        // ── Currency / international resolution ────────────────────────────────
        // The one rule for a customer's country (SellableCurrency::forCustomer,
        // owner 2026-10-29): Kenya → KES, a sellable own currency → that, else
        // USD. Without a country the sale is the outlet's — or, on an edit, stays as it is.
        $customerCountryCode = strtoupper($validated['customer_country_code'] ?? '');
        $isInternational     = \App\Support\SellableCurrency::isForeign($customerCountryCode);
        $resolvedCurrency = $customerCountryCode !== ''
            ? \App\Support\SellableCurrency::forCustomer($customerCountryCode)
            : $order->currency_code;

        // The customer's own choice (owner, 2026-10-29): "when someone says USD
        // we quote in USD; when someone says rands, in rands".
        $currencyAsked = \App\Support\SellableCurrency::chosen($validated['currency_code'] ?? null, $customerCountryCode, $validated['currency_reason'] ?? null, 'currency_reason');
        if ($currencyAsked !== null) {
            $resolvedCurrency = $currencyAsked;
        }

        if ($refusal = $this->refuseLinesPricedInAnotherCurrency($validated, $resolvedCurrency, Outlet::findOrFail($outletId))) {
            return $refusal;
        }

        DB::beginTransaction();
        try {
            $order = Order::with('items')->whereKey($order->id)->lockForUpdate()->firstOrFail();
            if ($order->status !== 'pending' || $order->payment_status !== 'pending') {
                abort(409, 'This order is no longer an unpaid pending order. Reload it before editing.');
            }
            $profiledLines = $this->preserveProfiledPendingLines($order, $validated['production_items'] ?? []);
            // ── 1. Return the stock held by the old items ─────────────────────
            // A new-model pending order only RESERVED its stock, so release the
            // reservation (physical count untouched). A LEGACY order created
            // before the reservation model had its on_hand deducted (marked
            // committed by the migration, never reserved) — restore the physical
            // count instead and clear the committed flag so the edited order
            // re-enters the new model cleanly (reserve → commit on pay). MTO
            // lines were never inventory-backed.
            //
            // An order holding NEITHER (all three flags null — a guest storefront
            // order, or one whose phantom committed flag 2026_08_12_130000 cleared)
            // has nothing to give back: releasing its quantities would decrement
            // quantity_reserved out of reservations belonging to other pending
            // orders on the same row. Same guard as PosInventoryService::unwind.
            // stock_unwound_at means the goods were ALREADY given back — so this
            // order holds nothing, whatever the other two flags say. Without this
            // clause an order that was unwound (a cancel, or the reaper) and then
            // edited returned its units a SECOND time, inventing stock that is
            // not on the shelf. OrderLineEditor::stockMode() has always read the
            // flag; this path did not, and the two disagreed.
            $legacyCommitted = !$order->stock_unwound_at
                && $order->stock_committed_at && !$order->stock_reserved_at;
            $holdsStock      = !$order->stock_unwound_at
                && ($legacyCommitted || (bool) $order->stock_reserved_at);
            foreach ($holdsStock ? $order->items : [] as $oldItem) {
                if (str_starts_with($oldItem->notes ?? '', '__MTO__')) continue;
                if (!$oldItem->product_variant_id) continue;

                $inv = InventoryItem::where('outlet_id', $outletId)
                    ->where('product_variant_id', $oldItem->product_variant_id)
                    ->lockForUpdate()->first();
                if (!$inv) {
                    $inv = InventoryItem::whereNull('outlet_id')
                        ->where('product_variant_id', $oldItem->product_variant_id)
                        ->lockForUpdate()->first();
                }
                if (!$inv) continue;
                if ($legacyCommitted) {
                    $inv->adjustQuantity((int) $oldItem->quantity, 'void_return', Order::class, $order->id, $request->user()->id);
                } else {
                    $inv->release((int) $oldItem->quantity);
                }
            }
            if ($legacyCommitted) {
                $order->forceFill(['stock_committed_at' => null])->save();
            }

            // ── 2. Delete old order items ─────────────────────────────────────
            // COGS: keep each old line's cost snapshot so editing a pending
            // order doesn't silently re-cost it at today's prices. Keyed by
            // product+variant; lines added in this edit resolve fresh below.
            $oldLineCosts = OrderItem::where('order_id', $order->id)
                ->whereNotNull('cost_price')
                ->get(['product_id', 'product_variant_id', 'cost_price', 'cost_source'])
                ->keyBy(fn ($i) => $i->product_id . ':' . ($i->product_variant_id ?? ''));
            OrderItem::where('order_id', $order->id)
                ->whereNotIn('id', collect($profiledLines)->map(fn ($line) => $line->id)->all())->delete();

            // ── 3. Validate stock + build new items ───────────────────────────
            $itemsData    = [];
            $itemSubtotal = 0;
            // Everything taken off this order, measured together (owner's 5%).
            $tally        = \App\Support\DiscountRule::tally();

            foreach ($validated['items'] ?? [] as $idx => $item) {
                $variantId    = $item['variant_id'] ?? null;
                $variantModel = $variantId ? ProductVariant::find($variantId) : null;
                $productId    = $variantModel?->product_id ?? (int)($item['product_id'] ?? 0);

                $inv = null;
                if ($variantId) {
                    $inv = InventoryItem::where('outlet_id', $outletId)
                        ->where('product_variant_id', $variantId)
                        ->lockForUpdate()->first();
                }
                if (!$inv && $productId) {
                    $inv = InventoryItem::where('outlet_id', $outletId)
                        ->where('product_id', $productId)
                        ->whereNull('product_variant_id')->lockForUpdate()->first();
                }
                if (!$inv && $variantId) {
                    $inv = InventoryItem::whereNull('outlet_id')
                        ->where('product_variant_id', $variantId)
                        ->lockForUpdate()->first();
                }
                if (!$inv && $productId) {
                    $inv = InventoryItem::whereNull('outlet_id')
                        ->where('product_id', $productId)
                        ->whereNull('product_variant_id')->lockForUpdate()->first();
                }

                $available = $inv ? $inv->quantity_available : 0;
                if (!$inv || $available < $item['quantity']) {
                    DB::rollBack();
                    $name = $variantModel?->product?->translations->first()?->name
                         ?? ($productId ? Product::with('translations')->find($productId)?->translations->first()?->name : null)
                         ?? "Product #{$productId}";
                    return response()->json([
                        'message' => "Insufficient stock for \"{$name}\". Available: {$available}.",
                    ], 422);
                }

                // A price keeps its cents (CustomerMoney::price).
                $item['unit_price'] = \App\Support\CustomerMoney::price((float) $item['unit_price']);
                $lineBase     = $item['unit_price'] * $item['quantity'];
                $discType     = $item['discount_type'] ?? 'none';
                $discVal      = (float)($item['discount_value'] ?? 0);
                $lineDiscount = OrderTotals::resolveDiscount($discType, $discVal, $lineBase);
                // pos.discount is checked here, against the RESOLVED amount, so
                // a flat discount cannot walk around the percentage ceiling.
                PosDiscountPolicy::assertAllowed(auth()->user(), $lineDiscount, $lineBase, "items.{$idx}.discount_value");
                $catUnit = \App\Support\DiscountRule::catalogueUnit($productId ?: null, $variantId, $resolvedCurrency);
                \App\Support\DiscountRule::assertLineWithin(
                    auth()->user(), (float) $item['unit_price'], (int) $item['quantity'], $lineDiscount,
                    $catUnit, "items.{$idx}.unit_price", "items.{$idx}.discount_value",
                );
                [$given, $givenBase, $short] = \App\Support\DiscountRule::lineGiven((float) $item['unit_price'], (int) $item['quantity'], $lineDiscount, $catUnit);
                $tally->line($given, $givenBase, $short ? "items.{$idx}.unit_price" : "items.{$idx}.discount_value");
                // Checked above at its exact figure; billed as a whole unit.
                $lineDiscount  = \App\Support\CustomerMoney::whole($lineDiscount);
                $lineSubtotal  = $lineBase - $lineDiscount;
                $itemSubtotal += $lineSubtotal;

                $taxCalcLine = TaxCalculationService::calculateLine(
                    $item['unit_price'], $item['quantity'], $productId, $taxInclusive
                );
                $lineTotal = $taxInclusive
                    ? $lineSubtotal
                    : $lineSubtotal + round($taxCalcLine['tax_amount'], 2);

                $variant     = $variantModel ? $variantModel->load('product.translations') : null;
                $productName = $variant?->product?->translations->firstWhere('language_code', 'en')?->name
                    ?? $variant?->product?->translations->first()?->name
                    ?? ($productId ? Product::with('translations')->find($productId)?->translations->firstWhere('language_code', 'en')?->name : null)
                    ?? 'Unknown';

                $itemsData[] = [
                    'variant'         => $variant,
                    'product_name'    => $productName,
                    'variant_id'      => $variantId,
                    'product_id'      => $productId,
                    'quantity'        => $item['quantity'],
                    'unit_price'      => $item['unit_price'],
                    // FIX 1: persist raw discount type + value
                    'discount_type'   => $discType,
                    'discount_value'  => $discVal,
                    'discount_amount' => round($lineDiscount, 2),
                    'tax_amount'      => round($taxCalcLine['tax_amount'], 2),
                    'total_price'     => round($lineTotal, 2),
                    'inventory'       => $inv,
                    'is_mto'          => false,
                ];
            }

            // ── Build order lines for MTO items (no stock deduction) ──────────
            foreach ($validated['production_items'] ?? [] as $pidx => $pi) {
                $profiledLine = $profiledLines[$pidx] ?? null;
                $mtoVariantId = $pi['variant_id'] ?? null;
                $mtoVariant   = $mtoVariantId ? ProductVariant::with('product.translations')->find($mtoVariantId) : null;
                $mtoProductId = $mtoVariant?->product_id ?? (int)($pi['product_id'] ?? 0);
                $mtoProduct   = (!$mtoVariant && $mtoProductId) ? Product::with('translations')->find($mtoProductId) : null;
                $mtoName      = $mtoVariant?->product?->translations->firstWhere('language_code', 'en')?->name
                    ?? $mtoVariant?->product?->translations->first()?->name
                    ?? $mtoProduct?->translations->firstWhere('language_code', 'en')?->name
                    ?? $mtoProduct?->translations->first()?->name
                    ?? 'Unknown';

                // No price sent — take the hub's, for the order's currency. A
                // product with no catalogue price at all is quoted later and
                // stays at 0; one the hub prices only in another currency it
                // cannot convert is refused rather than carried over raw.
                $mtoUnitPrice = (float)($pi['unit_price'] ?? 0);
                if ($mtoUnitPrice === 0.0) {
                    $mtoRows = CurrencyPricing::rowsFor($mtoProductId ?: null, $mtoVariantId);
                    $parentHasPrices = $mtoVariantId && DB::table('product_prices')->where('product_id', $mtoProductId)
                        ->whereNull('product_variant_id')->where('regular_price', '>', 0)->exists();
                    if ($mtoRows->isNotEmpty() || $parentHasPrices) {
                        $priced = CurrencyPricing::priceIn($mtoRows, $resolvedCurrency, $mtoProductId ?: null, $mtoVariantId);
                        if (!$priced) {
                            DB::rollBack();
                            return response()->json([
                                'message' => CurrencyPricing::unpriceableReason($mtoName, $resolvedCurrency),
                            ], 422);
                        }
                        // The advertised selling price, like the stocked
                        // lines. A production line carries no discount column,
                        // so the saving lands in the unit price itself rather
                        // than as a struck-through 'was'.
                        $mtoUnitPrice = $priced['effective_price'];
                    }
                }

                $mtoUnitPrice = \App\Support\CustomerMoney::price($mtoUnitPrice);

                // A made-to-order line carries no discount column, so a lower
                // price IS its discount: measured against the catalogue too.
                $mtoCat = \App\Support\DiscountRule::catalogueUnit($mtoProductId ?: null, $mtoVariantId, $resolvedCurrency);
                \App\Support\DiscountRule::assertLineWithin(
                    auth()->user(), $mtoUnitPrice, (int) $pi['quantity'], 0.0,
                    $mtoCat, "production_items.{$pidx}.unit_price", "production_items.{$pidx}.unit_price",
                );
                [$given, $givenBase] = \App\Support\DiscountRule::lineGiven($mtoUnitPrice, (int) $pi['quantity'], 0.0, $mtoCat);
                $tally->line($given, $givenBase, "production_items.{$pidx}.unit_price");
                $mtoBase      = $mtoUnitPrice * (int)$pi['quantity'];
                $mtoTaxCalc   = TaxCalculationService::calculateLine($mtoUnitPrice, (int)$pi['quantity'], $mtoProductId, $taxInclusive);
                $mtoLineTotal = $taxInclusive ? $mtoBase : $mtoBase + round($mtoTaxCalc['tax_amount'], 2);
                $itemSubtotal += $mtoBase;

                $itemsData[] = [
                    'variant'            => $mtoVariant,
                    'product_name'       => $mtoName,
                    'variant_id'         => $mtoVariantId,
                    'product_id'         => $mtoProductId,
                    'quantity'           => (int)$pi['quantity'],
                    'unit_price'         => $mtoUnitPrice,
                    'discount_type'      => 'none',
                    'discount_value'     => 0.0,
                    'discount_amount'    => 0.0,
                    'tax_amount'         => round($mtoTaxCalc['tax_amount'], 2),
                    'total_price'        => round($mtoLineTotal, 2),
                    'inventory'          => null,
                    'is_mto'             => true,
                    'production_notes'   => $pi['production_notes'] ?? null,
                    // FIX 4: structured measurement values for restore
                    'measurement_values' => $profiledLine
                        ? (is_string($profiledLine->measurement_values) ? json_decode($profiledLine->measurement_values, true) : $profiledLine->measurement_values)
                        : ($pi['measurement_values'] ?? null),
                    'measurement_profile_snapshot' => $profiledLine?->measurement_profile_snapshot,
                    '_profiled_line' => $profiledLine,
                ];
            }

            // ── 4. Recalculate totals ─────────────────────────────────────────
            $cartDiscType = $validated['cart_discount_type'] ?? 'none';
            $cartDiscVal  = (float)($validated['cart_discount_value'] ?? 0);
            $cartDiscount = OrderTotals::resolveDiscount($cartDiscType, $cartDiscVal, $itemSubtotal);
            PosDiscountPolicy::assertAllowed(auth()->user(), $cartDiscount, $itemSubtotal, 'cart_discount_value');
            // The lines and the cart together: at most 5% of the order's gross.
            $tally->amount($cartDiscount, 'cart_discount_value')->assert(auth()->user());
            // Checked above at its exact figure; billed as a whole unit.
            $cartDiscount = \App\Support\CustomerMoney::whole($cartDiscount);
            $shippingAmt  = $this->shippingFeeFor($validated, $resolvedCurrency, (float) $itemSubtotal);
            $totals       = OrderTotals::fromParts(
                $itemSubtotal,
                collect($itemsData)->sum('tax_amount'),
                $taxInclusive,
                $cartDiscount,
                $shippingAmt,
            );
            $totalAmount  = $totals->total;

            // ── 5. Customer resolution ────────────────────────────────────────
            $customerId   = $validated['customer_id'] ?? null;
            $linkedUserId = null;
            if ($customerId) {
                $cr = \App\Models\Customer::find($customerId);
                $linkedUserId = $cr?->user_id ?? null;
            }
            if (!$customerId && !empty($validated['new_customer'])) {
                $nc = $validated['new_customer'];
                $newCustomer = \App\Models\Customer::create([
                    'first_name' => $nc['first_name'],
                    'last_name'  => $nc['last_name'] ?? '',   // Customer model's creating() guard also defends against null here - belt-and-suspenders
                    'phone'      => $nc['phone'],
                    'email'      => $nc['email'] ?? null,
                    'company'    => $nc['company'] ?? null,
                    'created_by' => $request->user()->id,
                ]);
                $customerId = $newCustomer->id;
                $linkedUserId = null;
            }

            // ── 6. Update the order record ────────────────────────────────────
            $order->update([
                'currency_code'       => $resolvedCurrency,
                'customer_country_code' => $customerCountryCode ?: $order->customer_country_code,
                'is_international'    => $customerCountryCode !== '' ? $isInternational : $order->is_international,
                ...$totals->columns(),
                // FIX 2: persist raw cart discount type + value for lossless restore
                'cart_discount_type'  => $cartDiscType,
                'cart_discount_value' => $cartDiscVal,
                'user_id'             => $linkedUserId ?? $order->user_id,
                // FIX 3: persist customer FK so restore can re-link the record
                'customer_id'         => $customerId ?? $order->customer_id,
                'customer_first_name' => $validated['customer_first_name'] ?? $order->customer_first_name,
                'customer_last_name'  => $validated['customer_last_name']  ?? $order->customer_last_name,
                'customer_phone'      => $validated['customer_phone']       ?? $order->customer_phone,
                'customer_email'      => $validated['customer_email']       ?? $order->customer_email,
                'notes'               => $validated['notes']                ?? $order->notes,
            ]);

            if ($currencyAsked !== null) {
                \App\Services\OrderCurrencySwitch::recordChoice($order, $currencyAsked, $customerCountryCode,
                    \App\Support\SellableCurrency::forCustomer($customerCountryCode), $validated['currency_reason'] ?? null, $user ?? $request->user());
            }

            // ── 7. Create new order items + deduct updated stock ──────────────
            foreach ($itemsData as $item) {
                $lineAttributes = [
                    'order_id'           => $order->id,
                    'product_id'         => $item['product_id'] ?: ($item['variant']?->product_id),
                    'product_variant_id' => $item['variant_id'],
                    'product_name'       => $item['product_name'],
                    'variant_name'       => $item['variant']?->variant_name,
                    'sku'                => $item['variant']?->sku ?? ($item['product_id'] ? Product::find($item['product_id'])?->sku : null),
                    'quantity'           => $item['quantity'],
                    'unit_price'         => $item['unit_price'],
                    // COGS: reuse the original line's cost snapshot when the same
                    // product+variant survives the edit; resolve fresh for new lines.
                    ...(function () use ($oldLineCosts, $item) {
                        $pid = $item['product_id'] ?: ($item['variant']?->product_id);
                        $old = $oldLineCosts->get($pid . ':' . ($item['variant_id'] ?? ''));
                        if ($old) {
                            return ['cost_price' => $old->cost_price, 'cost_source' => $old->cost_source];
                        }
                        return app(\App\Services\CostResolver::class)->columns($pid, $item['variant_id']);
                    })(),
                    // FIX 1: persist raw discount type + value for lossless restore
                    'discount_type'      => $item['discount_type'],
                    'discount_value'     => $item['discount_value'],
                    'discount_amount'    => $item['discount_amount'],
                    'tax_amount'         => $item['tax_amount'],
                    'total_price'        => $item['total_price'],
                    'notes'              => ($item['is_mto'] ?? false)
                        ? '__MTO__' . (!empty($item['production_notes']) ? '|' . $item['production_notes'] : '')
                        : null,
                    // FIX 4: persist structured measurement values as JSON
                    'measurement_values' => !empty($item['measurement_values'])
                        ? json_encode($item['measurement_values'])
                        : null,
                    'measurement_profile_snapshot' => $item['measurement_profile_snapshot'] ?? null,
                    // Pin the exact inventory row this line drew from (see createPendingOrder).
                    'inventory_item_id'  => (!($item['is_mto'] ?? false) && $item['inventory'])
                        ? $item['inventory']->id
                        : null,
                ];
                if (!empty($item['_profiled_line'])) {
                    $item['_profiled_line']->fill($lineAttributes)->save();
                } else {
                    OrderItem::create($lineAttributes);
                }
                // MTO lines have no inventory row. Others RESERVE the new quantity
                // (physical count unchanged until the sale is paid).
                if (!($item['is_mto'] ?? false) && $item['inventory']) {
                    $item['inventory']->reserveUnits((int) round($item['quantity']));
                }
            }
            // This order is holding stock again, so it is no longer unwound.
            // Leaving the flag set made the hold permanent: a later human cancel
            // would early-return in unwindForOrder and never release it, so the
            // shelf stayed short with no order to explain it.
            $order->forceFill(['stock_reserved_at' => now(), 'stock_unwound_at' => null])->save();

            DB::commit();

            return response()->json([
                'message'       => 'Order updated.',
                'order_id'      => $order->id,
                'order_number'  => $order->order_number,
                'total_amount'  => $totalAmount,
                'currency_code' => $resolvedCurrency,
                'is_international' => $isInternational,
                'order'         => $this->transformSaleOrder($order->fresh(['items', 'payments'])),  // FIX 6
            ], 200);

        } catch (\Symfony\Component\HttpKernel\Exception\HttpExceptionInterface $e) {
            // A deliberate abort() — see the note on createSale's arm.
            DB::rollBack();
            throw $e;
        } catch (\Throwable $e) {
            DB::rollBack();
            Log::error('POS updatePendingOrder failed', ['order_id' => $id, 'error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to update order. Please try again.'], 500);
        }
    }


    private function pendingOrderReplay(Order $replay, int $outletId, int $actorId): JsonResponse
    {
        // The key deduplicates a submission. The original caller and outlet
        // still own the replay response and its customer's public order link.
        abort_unless((int) $replay->outlet_id === $outletId && (int) $replay->created_by === $actorId, 409,
            'This checkout request ID is already in use.');

        return response()->json([
            'message'           => 'Order already created.',
            'order_id'          => $replay->id,
            'order_number'      => $replay->order_number,
            'total_amount'      => $replay->total_amount,
            'currency_code'     => $replay->currency_code,
            'is_international'  => (bool) $replay->is_international,
            'is_deposit'        => $replay->payment_status === 'deposit',
            'deposit_amount'    => $replay->deposit_amount,
            'order'             => $this->transformSaleOrder($replay->load(['items', 'payments'])),
            'production_orders' => [],
            'public_token'      => $replay->public_token,
            'public_url'        => \App\Services\PaymentLinkService::publicUrl($replay),
            'replay'            => true,
        ], 200);
    }

    public function createPendingOrder(Request $request): JsonResponse
    {
        $this->restoreMaskedContacts($request);
        $validated = $request->validate([
            'client_request_id'                    => 'nullable|string|max:64',
            'duplicate_confirmation'              => 'nullable|string|max:100',
            'outlet_id'                            => 'required|exists:outlets,id',
            'customer_id'                          => 'nullable|exists:customers,id',
            'customer_first_name'                  => 'nullable|string|max:255',
            'customer_last_name'                   => 'nullable|string|max:255',
            'customer_phone'                       => ['nullable', 'string', 'max:30', $this->customerPhoneRule($request)],
            'customer_email'                       => 'nullable|email|max:255',
            'new_customer'                         => 'nullable|array',
            'new_customer.first_name'              => 'required_with:new_customer|string|max:100',
            'new_customer.last_name'               => 'nullable|string|max:100',
            'new_customer.phone'                   => ['required_with:new_customer', 'string', 'max:30', new \App\Rules\CustomerPhone()],
            'new_customer.email'                   => 'nullable|email|max:255',
            'new_customer.company'                 => 'nullable|string|max:255',
            // Country drives currency for international POS orders
            'customer_country_code'                => 'nullable|string|size:2',
            // The customer's choice of currency abroad (USD, rand, …) and, for KES abroad, why.
            'currency_code'                        => 'nullable|string|size:3',
            'currency_reason'                      => 'nullable|string|max:300',
            // Sales channel this order came through. Defaults to 'pos' so the POS
            // UI is unchanged; the WhatsApp agent (Neema) passes 'whatsapp' so the
            // order groups under "WhatsApp Orders". Fulfilment still draws stock
            // from the order's outlet — channel and outlet are orthogonal.
            'channel'                              => 'nullable|in:pos,whatsapp,online',
            // Which app a chat sale came from. Only meaningful with
            // channel=whatsapp; Messenger and Instagram sales ride the same
            // flow and differ only by this tag.
            'source_channel'                       => 'nullable|in:whatsapp,messenger,instagram',
            // items[] contains regular (in-stock) lines only.
            // MTO lines travel exclusively via production_items[] and are
            // excluded from items[] by the frontend to avoid the stock check.
            // A cart must have at least one entry across items or production_items.
            'items'                                => 'nullable|array',
            'items.*.variant_id'                   => 'nullable|exists:product_variants,id',
            'items.*.product_id'                   => 'nullable|exists:products,id',
            'items.*.quantity'                     => 'required|integer|min:1',
            'items.*.unit_price'                   => 'required|numeric|min:0',
            'items.*.price_currency'               => 'nullable|string|size:3',
            'items.*.discount_type'                => 'nullable|in:none,flat,percent',
            'items.*.discount_value'               => 'nullable|numeric|min:0',
            'cart_discount_type'                   => 'nullable|in:none,flat,percent',
            'cart_discount_value'                  => 'nullable|numeric|min:0',
            'shipping_amount'                      => 'nullable|numeric|min:0',
            'shipping_method_id'                   => 'nullable|exists:shipping_methods,id',
            'notes'                                => 'nullable|string|max:1000',
            'is_deposit'                           => 'nullable|boolean',
            'deposit_amount'                       => 'nullable|numeric|min:0.01',
            'production_items'                     => 'nullable|array',
            'production_items.*.variant_id'        => 'nullable|exists:product_variants,id',
            'production_items.*.product_id'        => 'required_with:production_items|exists:products,id',
            'production_items.*.quantity'          => 'required_with:production_items|integer|min:1',
            'production_items.*.unit_price'        => 'nullable|numeric|min:0',
            'production_items.*.price_currency'    => 'nullable|string|size:3',
            'production_items.*.production_notes'  => 'nullable|string|max:1000',
            // FIX 4: accept structured measurement values per MTO item
            'production_items.*.measurement_values' => 'nullable|array',
            'production_items.*.measurement_profile' => 'nullable|in:men,ladies',
            'production_items.*.measurement_profile_version' => 'nullable|string|regex:/^[a-f0-9]{64}$/',
        ]);

        // Guard: at least one regular item or one production item must be present
        if (empty($validated['items']) && empty($validated['production_items'])) {
            return response()->json(['message' => 'The cart must contain at least one item.'], 422);
        }

        $user     = $request->user();
        $outletId = (int) $validated['outlet_id'];
        $this->authoriseOutletAccess($user, $outletId);

        // Same replay fast path as createSale — a double-tapped "create order" is
        // worse here than a duplicate payment line, because a pending order also
        // reserves stock and can raise production orders.
        if ($replay = $this->findReplayedOrder($validated['client_request_id'] ?? null)) {
            return $this->pendingOrderReplay($replay, $outletId, (int) $user->id);
        }

        $outlet       = Outlet::findOrFail($outletId);
        $taxInclusive = TaxCalculationService::isTaxInclusive();

        // ── Currency / international resolution ────────────────────────────────
        // If the cashier specified a customer country, derive the currency from
        // that country's default (validated against active currencies).  Otherwise
        // fall back to the outlet-level currency.
        // The one rule for a customer's country (SellableCurrency::forCustomer,
        // owner 2026-10-29): Kenya → KES, a sellable own currency → that, else
        // USD. Without a country the sale is the outlet's.
        $customerCountryCode = strtoupper($validated['customer_country_code'] ?? '');
        $isInternational     = \App\Support\SellableCurrency::isForeign($customerCountryCode);
        $currencyCode = $customerCountryCode !== ''
            ? \App\Support\SellableCurrency::forCustomer($customerCountryCode)
            : $this->resolveCurrency($outlet);

        // The customer's own choice (owner, 2026-10-29): "when someone says USD
        // we quote in USD; when someone says rands, in rands".
        $currencyAsked = \App\Support\SellableCurrency::chosen($validated['currency_code'] ?? null, $customerCountryCode, $validated['currency_reason'] ?? null, 'currency_reason');
        if ($currencyAsked !== null) {
            $currencyCode = $currencyAsked;
        }

        // Who is taking this order decides who gets to price it. A cashier's
        // POS quotes in the order's currency already (see transformProduct), so
        // the price they send — including a deliberate override — stands. An
        // agent-taken order does not: Neema reads the catalogue in KES while
        // the currency here comes from the customer's country, and an unchecked
        // unit_price is exactly how KES figures ended up wearing a USD label.
        $channel   = $validated['channel'] ?? 'pos';
        $hubPrices = $channel !== 'pos';
        if (!$hubPrices && ($refusal = $this->refuseLinesPricedInAnotherCurrency($validated, $currencyCode, $outlet))) {
            return $refusal;
        }
        // Same resolver the website charges from, so an agent-taken order and a
        // web order for the same item come to the same money.
        $promoService  = new \App\Services\PromotionService();
        $promoProducts = [];

        DB::beginTransaction();
        try {
            $rawPhone = $validated['customer_phone'] ?? $validated['new_customer']['phone']
                ?? (!empty($validated['customer_id']) ? \App\Models\Customer::find($validated['customer_id'])?->phone : null);
            $duplicatePhone = \App\Support\OrderDuplicateGuard::phone($rawPhone);
            \App\Support\OrderDuplicateGuard::lock($duplicatePhone);
            if ($replay = $this->findReplayedOrder($validated['client_request_id'] ?? null)) {
                DB::rollBack();
                return $this->pendingOrderReplay($replay, $outletId, (int) $user->id);
            }
            $profileItems = $validated['production_items'] ?? [];
            $this->resolveNewMeasurementProfiles($profileItems);
            $validated['production_items'] = $profileItems;
            if ($duplicatePhone) {
                $basket = [];
                foreach (['items', 'production_items'] as $kind) {
                    foreach ($validated[$kind] ?? [] as $line) {
                        $variantId = $line['variant_id'] ?? null;
                        $basket[] = [
                            'product_id' => $variantId ? ProductVariant::find($variantId)?->product_id : ($line['product_id'] ?? null),
                            'variant_id' => $variantId,
                            'quantity' => $line['quantity'],
                            'measurements' => $line['measurement_values'] ?? [],
                            'profile' => $line['_measurement_profile_snapshot']['profile'] ?? null,
                            'made_to_order' => $kind === 'production_items',
                        ];
                    }
                }
                $confirmationInput = $validated;
                unset($confirmationInput['duplicate_confirmation']);
                $duplicate = \App\Support\OrderDuplicateGuard::challenge(
                    $duplicatePhone, $basket, $validated['client_request_id'] ?? '',
                    hash('sha256', json_encode([$user->id, $confirmationInput], JSON_THROW_ON_ERROR)),
                    $validated['duplicate_confirmation'] ?? null,
                );
                if ($duplicate) {
                    DB::rollBack();
                    return response()->json($duplicate, 409)->header('Cache-Control', 'no-store');
                }
            }
            $itemsData    = [];
            $itemSubtotal = 0;
            // Everything taken off this order, measured together (owner's 5%).
            $tally        = \App\Support\DiscountRule::tally();

            foreach ($validated['items'] ?? [] as $idx => $item) {
                $variantId    = $item['variant_id'] ?? null;
                $variantModel = $variantId ? ProductVariant::find($variantId) : null;
                $productId    = $variantModel?->product_id ?? (int)($item['product_id'] ?? 0);

                // Collect all candidate rows and pick the one with the most
                // available stock. This handles the case where a variant-specific
                // row exists with 0 stock while a product-level row has the stock.
                $candidateQueries = [];

                if ($variantId) {
                    // 1. Outlet-specific variant row
                    $row = InventoryItem::where('outlet_id', $outletId)
                        ->where('product_variant_id', $variantId)
                        ->lockForUpdate()->first();
                    if ($row) $candidateQueries[] = $row;
                }

                if ($productId) {
                    // 2. Outlet-specific product-level row
                    $row = InventoryItem::where('outlet_id', $outletId)
                        ->where('product_id', $productId)
                        ->whereNull('product_variant_id')
                        ->lockForUpdate()->first();
                    if ($row) $candidateQueries[] = $row;

                    if ($variantId) {
                        // 3. Warehouse variant row (outlet_id IS NULL)
                        $row = InventoryItem::whereNull('outlet_id')
                            ->where('product_variant_id', $variantId)
                            ->lockForUpdate()->first();
                        if ($row) $candidateQueries[] = $row;
                    }

                    // 4. Warehouse product-level row
                    $row = InventoryItem::whereNull('outlet_id')
                        ->where('product_id', $productId)
                        ->whereNull('product_variant_id')
                        ->lockForUpdate()->first();
                    if ($row) $candidateQueries[] = $row;
                }

                // Pick the row with the most available stock
                $inventory = collect($candidateQueries)
                    ->sortByDesc(fn ($i) => $i->quantity_available)
                    ->first();

                $available = $inventory ? $inventory->quantity_available : 0;
                if (!$inventory || $available < $item['quantity']) {
                    DB::rollBack();
                    $name = $variantModel?->product?->translations->first()?->name
                         ?? ($productId ? Product::with('translations')->find($productId)?->translations->first()?->name : null)
                         ?? "Product #{$productId}";
                    return response()->json(['message' => "Insufficient stock for \"{$name}\". Available: {$available}."], 422);
                }

                // Agent-taken order: the hub's own price for this currency, or
                // nothing. Refusing beats charging a KES number as USD.
                $unitPrice       = \App\Support\CustomerMoney::price((float) $item['unit_price']);
                $catalogueSaving = 0.0;   // a till operator types the price they mean
                $promotionSaving = 0.0;   // what a running promotion takes off this line
                if ($hubPrices) {
                    $priced = CurrencyPricing::catalogue($productId, $variantId, $currencyCode);
                    if (!$priced) {
                        DB::rollBack();
                        $name = $variantModel?->product?->translations->first()?->name
                             ?? ($productId ? Product::with('translations')->find($productId)?->translations->first()?->name : null)
                             ?? "Product #{$productId}";
                        return response()->json([
                            'message' => CurrencyPricing::unpriceableReason($name, $currencyCode),
                        ], 422);
                    }
                    // The line carries the LIST price and the saving shows as
                    // a discount, exactly as StorefrontCheckoutController does
                    // — so the website and the chat charge the same number and
                    // the receipt still says what the item normally costs.
                    //
                    // This used to be regular_price flat, ignoring the hub's
                    // own selling price. Neema quotes effective_price off the
                    // catalogue feed, so she said 18,000 for a Preaching Gown
                    // and the hub billed 20,000 — on 60 products.
                    $unitPrice = $priced['regular_price'];

                    $sellingUnit = $priced['effective_price'];
                    $promoProduct = $productId
                        ? ($promoProducts[$productId] ??= Product::find($productId))
                        : null;
                    if ($promoProduct && ($promo = $promoService->promotionFor($promoProduct))) {
                        $promotedUnit    = $promoService->discountedUnit($sellingUnit, $promo);
                        $promotionSaving = round(max(0, $sellingUnit - $promotedUnit) * $item['quantity'], 2);
                        $sellingUnit     = $promotedUnit;
                    }
                    $catalogueSaving = round(max(0, $unitPrice - $sellingUnit) * $item['quantity'], 2);
                }

                $lineBase     = $unitPrice * $item['quantity'];
                $discType     = $item['discount_type'] ?? 'none';
                $discVal      = (float)($item['discount_value'] ?? 0);
                $askedFor     = OrderTotals::resolveDiscount($discType, $discVal, $lineBase);
                // pos.discount is checked here, against the RESOLVED amount, so
                // a flat discount cannot walk around the percentage ceiling.
                // A product's own sale price is the shop's price, not anyone's
                // discretion, and is not counted. A running PROMOTION is: the
                // hub applies it by itself, so what the caller asks for comes
                // on top of it, and the two together may not pass max(5%, the
                // promotion's value) — no stacking, for Neema or anyone.
                PosDiscountPolicy::assertAllowed(
                    auth()->user(), $askedFor, $lineBase, "items.{$idx}.discount_value", $promotionSaving,
                );
                if ($hubPrices) {
                    $tally->line($askedFor + $promotionSaving, $lineBase, "items.{$idx}.discount_value", $promotionSaving);
                } else {
                    // A till operator's typed price is measured against the
                    // catalogue (an agent-taken line is priced by the hub itself).
                    $catUnit = \App\Support\DiscountRule::catalogueUnit($productId ?: null, $variantId, $currencyCode);
                    \App\Support\DiscountRule::assertLineWithin(
                        auth()->user(), $unitPrice, (int) $item['quantity'], $askedFor,
                        $catUnit, "items.{$idx}.unit_price", "items.{$idx}.discount_value",
                    );
                    [$given, $givenBase, $short] = \App\Support\DiscountRule::lineGiven($unitPrice, (int) $item['quantity'], $askedFor, $catUnit);
                    $tally->line($given, $givenBase, $short ? "items.{$idx}.unit_price" : "items.{$idx}.discount_value");
                }
                // Checked above at its exact figure; billed as a whole unit
                // (CustomerMoney). The catalogue saving is already whole: it is
                // the gap between two whole prices.
                $lineDiscount  = \App\Support\CustomerMoney::whole($askedFor + $catalogueSaving);
                $lineSubtotal  = $lineBase - $lineDiscount;
                $itemSubtotal += $lineSubtotal;

                $taxCalcLine = TaxCalculationService::calculateLine($unitPrice, $item['quantity'], $productId, $taxInclusive);
                $lineSubtotalForOrder = $taxInclusive ? $lineSubtotal : $lineSubtotal + round($taxCalcLine['tax_amount'], 2);

                $variant     = $variantModel ? $variantModel->load('product.translations') : null;
                $productName = $variant?->product?->translations->firstWhere('language_code', 'en')?->name
                    ?? $variant?->product?->translations->first()?->name
                    ?? ($productId ? Product::with('translations')->find($productId)?->translations->firstWhere('language_code', 'en')?->name : null)
                    ?? 'Unknown';

                $itemsData[] = [
                    'variant'         => $variant,
                    'product_name'    => $productName,
                    'variant_id'      => $variantId,
                    'product_id'      => $productId,
                    'quantity'        => $item['quantity'],
                    'unit_price'      => $unitPrice,
                    // FIX 1: persist raw discount type + value for lossless restore
                    'discount_type'   => $discType,
                    'discount_value'  => $discVal,
                    'discount_amount' => round($lineDiscount, 2),
                    'tax_amount'      => round($taxCalcLine['tax_amount'], 2),
                    'total_price'     => round($lineSubtotalForOrder, 2),
                    'inventory'       => $inventory,
                    'is_mto'          => false,
                ];
            }

            // ── Build order lines for MTO (production) items ──────────────────
            // These travel via production_items[] only. No stock deduction;
            // the item is made to order and inventory will be added on completion.
            foreach ($validated['production_items'] ?? [] as $pidx => $pi) {
                $mtoVariantId = $pi['variant_id'] ?? null;
                $mtoVariant  = $mtoVariantId ? ProductVariant::with('product.translations')->find($mtoVariantId) : null;
                $mtoProductId = $mtoVariant?->product_id ?? (int)($pi['product_id'] ?? 0);
                $mtoProduct   = (!$mtoVariant && $mtoProductId) ? Product::with('translations')->find($mtoProductId) : null;
                $mtoName     = $mtoVariant?->product?->translations->firstWhere('language_code', 'en')?->name
                    ?? $mtoVariant?->product?->translations->first()?->name
                    ?? $mtoProduct?->translations->firstWhere('language_code', 'en')?->name
                    ?? $mtoProduct?->translations->first()?->name
                    ?? 'Unknown';

                // Use the unit_price from the production_items entry if provided,
                // otherwise take the hub's catalogue price for this currency. An
                // agent-taken order is always priced by the hub, for the same
                // reason the stocked lines above are. A product the hub holds no
                // price for at all is a made-to-measure line quoted later — it
                // stays at 0 rather than blocking the cashier.
                $mtoUnitPrice = (float)($pi['unit_price'] ?? 0);
                if ($hubPrices || $mtoUnitPrice === 0.0) {
                    $mtoRows = CurrencyPricing::rowsFor($mtoProductId ?: null, $mtoVariantId);
                    $parentHasPrices = $mtoVariantId && DB::table('product_prices')->where('product_id', $mtoProductId)
                        ->whereNull('product_variant_id')->where('regular_price', '>', 0)->exists();
                    if ($hubPrices || $mtoRows->isNotEmpty() || $parentHasPrices) {
                        $priced = CurrencyPricing::priceIn($mtoRows, $currencyCode, $mtoProductId ?: null, $mtoVariantId);
                        if (!$priced) {
                            DB::rollBack();
                            return response()->json([
                                'message' => CurrencyPricing::unpriceableReason($mtoName, $currencyCode),
                            ], 422);
                        }
                        // The advertised selling price, like the stocked
                        // lines. A production line carries no discount column,
                        // so the saving lands in the unit price itself rather
                        // than as a struck-through 'was'.
                        $mtoUnitPrice = $priced['effective_price'];
                    }
                }

                $mtoUnitPrice = \App\Support\CustomerMoney::price($mtoUnitPrice);

                // A made-to-order line carries no discount column, so a lower
                // price IS its discount: measured against the catalogue too.
                $mtoCat = $hubPrices ? null
                    : \App\Support\DiscountRule::catalogueUnit($mtoProductId ?: null, $mtoVariantId, $currencyCode);
                \App\Support\DiscountRule::assertLineWithin(
                    auth()->user(), $mtoUnitPrice, (int) $pi['quantity'], 0.0,
                    $mtoCat, "production_items.{$pidx}.unit_price", "production_items.{$pidx}.unit_price",
                );
                [$given, $givenBase] = \App\Support\DiscountRule::lineGiven($mtoUnitPrice, (int) $pi['quantity'], 0.0, $mtoCat);
                $tally->line($given, $givenBase, "production_items.{$pidx}.unit_price");
                $mtoBase         = $mtoUnitPrice * (int)$pi['quantity'];
                $mtoTaxCalc      = TaxCalculationService::calculateLine($mtoUnitPrice, (int)$pi['quantity'], $mtoProductId, $taxInclusive);
                $mtoLineTotal    = $taxInclusive ? $mtoBase : $mtoBase + round($mtoTaxCalc['tax_amount'], 2);
                $itemSubtotal   += $mtoBase;

                $itemsData[] = [
                    'variant'            => $mtoVariant,
                    'product_name'       => $mtoName,
                    'variant_id'         => $mtoVariantId,
                    'product_id'         => $mtoProductId,
                    'quantity'           => (int)$pi['quantity'],
                    'unit_price'         => $mtoUnitPrice,
                    'discount_type'      => 'none',
                    'discount_value'     => 0.0,
                    'discount_amount'    => 0.0,
                    'tax_amount'         => round($mtoTaxCalc['tax_amount'], 2),
                    'total_price'        => round($mtoLineTotal, 2),
                    'inventory'          => null,   // no inventory deduction for MTO
                    'is_mto'             => true,
                    'production_notes'   => $pi['production_notes'] ?? null,
                    // FIX 4: structured measurement values for restore
                    'measurement_values' => $pi['measurement_values'] ?? null,
                    'measurement_profile_snapshot' => $pi['_measurement_profile_snapshot'] ?? null,
                ];
            }

            $cartDiscType = $validated['cart_discount_type'] ?? 'none';
            $cartDiscVal  = (float)($validated['cart_discount_value'] ?? 0);
            $cartDiscount = OrderTotals::resolveDiscount($cartDiscType, $cartDiscVal, $itemSubtotal);
            PosDiscountPolicy::assertAllowed(auth()->user(), $cartDiscount, $itemSubtotal, 'cart_discount_value');
            // The lines and the cart together: at most 5% of the order's gross.
            $tally->amount($cartDiscount, 'cart_discount_value')->assert(auth()->user());
            // Checked above at its exact figure; billed as a whole unit.
            $cartDiscount = \App\Support\CustomerMoney::whole($cartDiscount);
            $shippingAmt  = $this->shippingFeeFor($validated, $currencyCode, (float) $itemSubtotal);
            $totals       = OrderTotals::fromParts(
                $itemSubtotal,
                collect($itemsData)->sum('tax_amount'),
                $taxInclusive,
                $cartDiscount,
                $shippingAmt,
            );
            $totalAmount  = $totals->total;
            $isDeposit    = !empty($validated['is_deposit']);
            $depositAmt   = $isDeposit ? round((float)($validated['deposit_amount'] ?? 0), 2) : null;

            $customerId   = $validated['customer_id'] ?? null;
            $linkedUserId = null;
            if ($customerId) {
                $cr = \App\Models\Customer::find($customerId);
                $linkedUserId = $cr?->user_id ?? null;
            }
            if (!$customerId && !empty($validated['new_customer'])) {
                $nc = $validated['new_customer'];
                $newCustomer = \App\Models\Customer::create([
                    'first_name' => $nc['first_name'],
                    'last_name'  => $nc['last_name'] ?? '',   // Customer model's creating() guard also defends against null here - belt-and-suspenders
                    'phone'      => $nc['phone'],
                    'email'      => $nc['email'] ?? null,
                    'company'    => $nc['company'] ?? null,
                    'created_by' => $user->id,
                ]);
                $customerId = $newCustomer->id;
                $validated['customer_first_name'] = $validated['customer_first_name'] ?? $nc['first_name'];
                $validated['customer_last_name']  = $validated['customer_last_name']  ?? ($nc['last_name'] ?? null);
                $validated['customer_phone']      = $validated['customer_phone']      ?? $nc['phone'];
                $validated['customer_email']      = $validated['customer_email']      ?? ($nc['email'] ?? null);
            }

            $numberPrefix = match ($channel) {
                'whatsapp' => 'WA-',
                'online'   => 'ONL-',
                default    => 'POS-',
            };
            $prefix      = $numberPrefix . date('ymd') . '-';
            $orderNumber = $this->generateUniqueOrderNumber($prefix);

            $order = Order::create([
                'order_number'        => $orderNumber,
                'client_request_id'   => $validated['client_request_id'] ?? null,
                'outlet_id'           => $outletId,
                'user_id'             => $linkedUserId,
                'order_type'          => $channel,
                // 'whatsapp' is a chat sale; the optional source lets the same
                // flow carry Messenger and Instagram sales without a new
                // pipeline — the bucket is the queue, the source is the app.
                'sales_bucket'        => $channel === 'whatsapp' ? 'chat'
                                          : ($channel === 'online' ? 'web' : 'till'),
                'source_channel'      => $channel === 'whatsapp'
                                          ? (in_array($validated['source_channel'] ?? null, ['whatsapp', 'messenger', 'instagram'], true)
                                              ? $validated['source_channel'] : 'whatsapp')
                                          : ($channel === 'online' ? 'website' : 'walk_in'),
                'status'              => 'pending',
                'payment_status'      => 'pending',
                'currency_code'       => $currencyCode,
                'customer_country_code' => $customerCountryCode ?: null,
                'is_international'    => $isInternational,
                ...$totals->columns(),
                // FIX 2: persist raw cart discount type + value for lossless restore
                'cart_discount_type'  => $cartDiscType,
                'cart_discount_value' => $cartDiscVal,
                // FIX 3: persist customer FK so restore can re-link the record
                'customer_id'         => $customerId,
                'customer_first_name' => $validated['customer_first_name'] ?? null,
                'customer_last_name'  => $validated['customer_last_name']  ?? null,
                'customer_phone'      => $validated['customer_phone']       ?? $duplicatePhone,
                'customer_email'      => $validated['customer_email']       ?? null,
                'deposit_amount'      => $depositAmt,
                'notes'               => $validated['notes'] ?? null,
                'created_by'          => $user->id,
            ]);

            if ($currencyAsked !== null) {
                \App\Services\OrderCurrencySwitch::recordChoice($order, $currencyAsked, $customerCountryCode,
                    \App\Support\SellableCurrency::forCustomer($customerCountryCode), $validated['currency_reason'] ?? null, $user ?? $request->user());
            }

            $mtoLines = [];
            foreach ($itemsData as $item) {
                $createdLine = OrderItem::create([
                    'order_id'           => $order->id,
                    'product_id'         => $item['product_id'] ?: ($item['variant']?->product_id),
                    'product_variant_id' => $item['variant_id'],
                    'product_name'       => $item['product_name'],
                    'variant_name'       => $item['variant']?->variant_name,
                    'sku'                => $item['variant']?->sku ?? ($item['product_id'] ? Product::find($item['product_id'])?->sku : null),
                    'quantity'           => $item['quantity'],
                    'unit_price'         => $item['unit_price'],
                    // COGS: snapshot per-unit cost (KES) at time of sale.
                    ...app(\App\Services\CostResolver::class)->columns(
                        $item['product_id'] ?: ($item['variant']?->product_id),
                        $item['variant_id']
                    ),
                    // FIX 1: persist raw discount type + value for lossless restore
                    'discount_type'      => $item['discount_type'],
                    'discount_value'     => $item['discount_value'],
                    'discount_amount'    => $item['discount_amount'],
                    'tax_amount'         => $item['tax_amount'],
                    'total_price'        => $item['total_price'],
                    'notes'              => ($item['is_mto'] ?? false)
                        ? '__MTO__' . (!empty($item['production_notes']) ? '|' . $item['production_notes'] : '')
                        : null,
                    // FIX 4: persist structured measurement values as JSON
                    'measurement_values' => !empty($item['measurement_values'])
                        ? json_encode($item['measurement_values'])
                        : null,
                    'measurement_profile_snapshot' => $item['measurement_profile_snapshot'] ?? null,
                    // Pin the exact inventory row this line drew from, so commit /
                    // void / restore act on precisely this row (not a re-resolved one).
                    'inventory_item_id'  => (!($item['is_mto'] ?? false) && $item['inventory'])
                        ? $item['inventory']->id
                        : null,
                ]);
                if ($item['is_mto'] ?? false) {
                    $mtoLines[] = $createdLine;
                }
                // MTO lines have no inventory — the item is made to order. Others
                // RESERVE stock (physical count stays put until the sale is paid).
                if (!($item['is_mto'] ?? false) && $item['inventory']) {
                    $item['inventory']->reserveUnits((int) $item['quantity']);
                }
            }
            $order->forceFill(['stock_reserved_at' => now()])->save();

            $raisedProductionOrders = [];
            foreach ($validated['production_items'] ?? [] as $pi) {
                $prodNum = 'PO-' . date('ymd') . '-' . strtoupper(Str::random(5));
                while (DB::table('production_orders')->where('order_number', $prodNum)->exists()) {
                    $prodNum = 'PO-' . date('ymd') . '-' . strtoupper(Str::random(5));
                }
                $productionOrderId = DB::table('production_orders')->insertGetId([
                    'order_number'       => $prodNum,
                    'product_id'         => $pi['product_id'],
                    'product_variant_id' => $pi['variant_id'] ?? null,
                    'quantity'           => $pi['quantity'],
                    'priority'           => 'normal',
                    'status'             => 'draft',
                    'outlet_id'          => $outletId,
                    'customer_order_id'  => $order->id,
                    'is_customer_order'  => true,
                    'due_date'           => now()->addDays(14)->toDateString(),
                    'notes'              => $pi['production_notes'] ?? null,
                    // Carry the measurements the cashier captured at POS onto the
                    // production order so the workshop actually sees them (the
                    // production module reads production_orders.measurements, not
                    // the order line). Without this they were captured but never
                    // surfaced to production.
                    'measurements'       => !empty($pi['measurement_values']) ? json_encode($pi['measurement_values']) : null,
                    'created_by'         => $user->id,
                    'created_at'         => now(),
                    'updated_at'         => now(),
                ]);
                $raisedProductionOrders[] = $prodNum;

                // Link the job to the made-to-order line it is for, so the
                // finished garment can be held for this customer (MtoFulfilment).
                // Jobs and lines come from the same cart in the same order, so
                // each job takes the next unlinked made-to-order line of its
                // product — two gowns for two people pair up one to one.
                $job  = ProductionOrder::find($productionOrderId);
                $line = collect($mtoLines)->first(fn ($l) => $l->production_order_id === null
                    && (int) $l->product_id === (int) $pi['product_id']
                    && (empty($pi['variant_id']) || (int) $l->product_variant_id === (int) $pi['variant_id']));
                if ($line) {
                    MtoFulfilment::link($job, $line);
                }
            }

            DB::commit();

            return response()->json([
                'message'           => 'Order created. Awaiting payment.',
                'order_id'          => $order->id,
                'order_number'      => $order->order_number,
                'total_amount'      => $totalAmount,
                'currency_code'     => $currencyCode,
                'is_international'  => $isInternational,
                'is_deposit'        => $isDeposit,
                'deposit_amount'    => $depositAmt,
                'order'             => $this->transformSaleOrder($order->load(['items', 'payments'])),  // FIX 6
                'production_orders' => $raisedProductionOrders,
                // The durable customer-facing link. Neema stores this at push
                // time and sends it to the buyer, so the link keeps working
                // long after any 72-hour pay session has lapsed.
                'public_token'      => $order->public_token,
                'public_url'        => \App\Services\PaymentLinkService::publicUrl($order),
            ], 201);

        } catch (\Illuminate\Database\UniqueConstraintViolationException $e) {
            // Concurrent submits of the same attempt: the index rejected this one,
            // the other already created the order. Return the winner's.
            DB::rollBack();
            $replay = $this->findReplayedOrder($validated['client_request_id'] ?? null);
            if ($replay) {
                return $this->pendingOrderReplay($replay, $outletId, (int) $user->id);
            }
            Log::error('POS createPendingOrder failed', ['error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to create order. Please try again.'], 500);
        } catch (\Symfony\Component\HttpKernel\Exception\HttpExceptionInterface $e) {
            // A deliberate abort() — see the note on createSale's arm.
            DB::rollBack();
            throw $e;
        } catch (\Throwable $e) {
            DB::rollBack();
            Log::error('POS pending order failed', ['error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to create order. Please try again.'], 500);
        }
    }

    /**
     * POST /admin/pos/pending-order/{id}/pay
     *
     * Phase 2 — records payments against a pending POS order.
     * Handles proof-of-payment file upload and advances order status.
     */
    public function recordPosPay(Request $request, int $id): JsonResponse
    {
        $order = $this->findPosSaleForAction($id);
        $this->authoriseOutletAccess($request->user(), $order->outlet_id);

        // A dead order takes no payment at the till either (Order::isPayable).
        if ($refusal = \App\Support\PaymentGate::refuseStaff($order)) {
            return $refusal;
        }

        if (!in_array($order->payment_status, ['pending', 'partial', 'deposit'])) {
            return response()->json(['message' => 'Order is already paid or cannot accept further payments.'], 422);
        }

        // A LIVE order that is also marked unwound is telling two stories: the
        // goods were given back, yet the order still expects to sell them. Taking
        // payment here would either deduct nothing (the goods walk out and the
        // count never moves) or commit a reservation that was released long ago,
        // stealing units earmarked for somebody else's order.
        //
        // Refuse and say so. A silent skip is the worse bug: it looks like a
        // completed sale and quietly breaks the shelf.
        if ($order->stock_unwound_at && !in_array($order->status, Order::DEAD_STATUSES, true)) {
            return response()->json([
                'message' => "This order's stock hold is stale — its goods were returned to the shelf. "
                           . 'Open the order, re-save it to take the stock again, then accept payment.',
                'reason'  => 'stale_stock_hold',
            ], 422);
        }

        // The morning check, as for a sale: money taken at the POS goes into
        // today's till, whatever the tender.
        if ($refusal = \App\Services\Tills\TillGate::refusal($request->user(), (int) $order->outlet_id)) {
            return $refusal;
        }

        $validated = $request->validate([
            'payments'                 => 'nullable|array|min:1',
            'payments.*.method'        => 'required_with:payments|string|max:50',
            'payments.*.amount'        => 'required_with:payments|numeric|min:0.01',
            'payments.*.reference'     => 'nullable|string|max:255',
            'payments.*.cash_received' => 'nullable|numeric|min:0',
            'method'                   => 'nullable|string|max:50',
            'amount'                   => 'nullable|numeric|min:0.01',
            'reference'                => 'nullable|string|max:255',
            'cash_received'            => 'nullable|numeric|min:0',
            'proof_of_payment'         => 'nullable|file|mimes:pdf,jpg,jpeg,png,webp|max:10240',
            'is_deposit'               => 'nullable|boolean',
            'deposit_amount'           => 'nullable|numeric|min:0.01',
        ]);

        $paymentsInput = $validated['payments'] ?? [[
            'method'        => $validated['method'] ?? 'cash',
            'amount'        => $validated['amount'] ?? $order->total_amount,
            'reference'     => $validated['reference'] ?? null,
            'cash_received' => $validated['cash_received'] ?? null,
        ]];

        $isDeposit   = !empty($validated['is_deposit']);
        $depositAmt  = $isDeposit ? (float)($validated['deposit_amount'] ?? 0) : null;
        $totalPaying = collect($paymentsInput)->sum('amount');
        // The sufficiency check (against the OUTSTANDING balance, not the full
        // total) is done inside the transaction under a row lock — see below.

        // Load payment method types once so any method configured with type='cash'
        // is treated identically to the built-in 'cash' code: no approval needed,
        // but admin is notified immediately via paymentReceived.
        $inputCodes    = collect($paymentsInput)->pluck('method')->filter()->unique()->toArray();
        $pmMethodRows  = DB::table('payment_methods')
            ->whereIn('code', $inputCodes)
            ->get(['code', 'type', 'requires_approval'])
            ->keyBy('code');
        $pmMethodTypes = $pmMethodRows->map(fn ($r) => $r->type);

        $isCashType = fn (string $code): bool =>
            $code === 'cash' || ($pmMethodTypes->get($code) === 'cash');

        DB::beginTransaction();
        try {
            // Lock the order row so concurrent payments on the same order
            // serialize (otherwise two in-flight/double-tapped payments both read
            // the same balance and both post — overpaying). Size the requirement
            // against the OUTSTANDING balance (net of prior deposits/part-payments
            // and refunds), NOT the full total — otherwise paying the balance on a
            // deposited order is wrongly rejected and forces a full re-tender.
            $order = Order::with('items')->where('id', $order->id)->lockForUpdate()->firstOrFail();

            // ── Replay guard ─────────────────────────────────────────────────
            // A double/triple-tapped Pay button — or any client retry — used to
            // write one payment row per submit. Order #53 collected three
            // identical KES 8,000 rows at 08:35:49, :50 and :51, and because
            // there is no way to remove two payment lines, somebody voided the
            // whole legitimate KES 15,000 sale to clean it up.
            //
            // The order row is locked above, so concurrent submits serialise
            // here and this check sees the rows the earlier one wrote. Nobody
            // can key the same method AND the same amount on the same order
            // twice within seconds by hand, so an exact match that recent is
            // THIS submit arriving again, not a second real payment. Treat it
            // as a replay: write nothing, and report the order as it stands.
            //
            // Deliberately a no-op 200 and not a 4xx — a replay means the
            // client never heard us the first time, and it should be able to
            // retry safely and get the truth back.
            $replayCutoff = now()->subSeconds(self::PAYMENT_REPLAY_WINDOW_SECONDS);
            $isReplay = collect($paymentsInput)->every(
                fn ($p) => Payment::where('order_id', $order->id)
                    ->where('payment_method', $p['method'] ?? 'cash')
                    ->where('amount', (float) ($p['amount'] ?? 0))
                    ->whereIn('status', ['paid', 'pending'])
                    ->where('created_at', '>=', $replayCutoff)
                    ->exists()
            );
            if ($isReplay) {
                DB::commit(); // nothing was written; just release the lock
                Log::info('POS recordPosPay replay ignored', [
                    'order_id' => $order->id,
                    'user_id'  => $request->user()?->id,
                    'payments' => $paymentsInput,
                ]);
                return response()->json([
                    'message'        => 'Payment already recorded.',
                    'order'          => $this->transformSaleOrder($order->fresh(['items', 'payments'])),
                    'change'         => 0,
                    'payment_status' => $order->payment_status,
                    'needs_approval' => false,
                    'proof_uploaded' => false,
                    'replay'         => true,
                ], 200);
            }

            $outstanding = $order->outstandingBalance();
            $required    = $isDeposit ? (float) $depositAmt : $outstanding;

            if ($totalPaying < $required - 0.01) {
                DB::rollBack();
                return response()->json([
                    'message' => "Payment ({$totalPaying}) does not cover " . ($isDeposit ? "the deposit ({$required})" : "the outstanding balance ({$outstanding})") . ".",
                ], 422);
            }
            if ($totalPaying > $outstanding + 0.01) {
                DB::rollBack();
                return response()->json([
                    'message' => "Payment ({$totalPaying}) exceeds the outstanding balance ({$outstanding}).",
                ], 422);
            }

            $primaryChange    = 0;
            $totalCash        = 0;
            $totalCard        = 0;
            $totalMpesa       = 0;
            $totalSales       = 0;
            $proofPaymentId   = null;
            $anyNeedsApproval = false;
            $createdIds       = [];

            foreach ($paymentsInput as $pmt) {
                $pmtAmount     = (float)$pmt['amount'];
                $pmtMethod     = $pmt['method'] ?? 'other';
                // Approval policy is per-method (PaymentMethod::deriveRequiresApproval),
                // the same source of truth used by addPayment and the frontend. Cash
                // and I&M settle instantly (notification only); cheque / bank transfer
                // / Western Union / MoneyGram are held for admin review.
                $pmtIsCash     = $isCashType($pmtMethod);
                $pmtRow        = $pmMethodRows->get($pmtMethod);
                $needsApproval = PaymentMethod::deriveRequiresApproval(
                    $pmtMethod,
                    $pmtRow?->type,
                    $pmtRow?->requires_approval,
                );

                // Validate cash tendered (applies to all cash-type methods)
                $pmtCashRec = null;
                $pmtChange  = null;
                if ($pmtIsCash) {
                    $cashRec = (float)($pmt['cash_received'] ?? 0);
                    if ($cashRec > 0 && $cashRec < $pmtAmount) {
                        DB::rollBack();
                        return response()->json(['message' => 'Cash received is less than payment amount.'], 422);
                    }
                    $register = CashRegister::where('outlet_id', $order->outlet_id)
                        ->where('opened_by', $request->user()->id)
                        ->where('status', 'open')
                        ->latest('opened_at')
                        ->first();
                    if (!$register) {
                        DB::rollBack();
                        return response()->json(['message' => 'Cash register is not open. Please open your register first.'], 422);
                    }
                    $primaryChange = max(0, ($cashRec ?: $pmtAmount) - $pmtAmount);
                    $pmtCashRec    = $cashRec ?: $pmtAmount;
                    $pmtChange     = $primaryChange;
                }

                $payment = Payment::create([
                    'recorded_by' => $request->user()->id,   // who took it at the till (4D)
                    'order_id'           => $order->id,
                    'amount'             => $pmtAmount,
                    'currency_code'      => $order->currency_code,
                    'payment_method'     => $pmtMethod,
                    'status'             => $needsApproval ? 'pending' : 'paid',
                    'provider_reference' => $pmt['reference'] ?? null,
                    'phone_number'       => $pmtMethod === 'mpesa' ? ($order->customer_phone ?? null) : null,
                    'cash_received'      => $pmtCashRec,
                    'change_given'       => $pmtChange,
                    'paid_at'            => $needsApproval ? null : now(),
                    'tax_inclusive'      => $order->prices_include_tax ?? true,
                    'requires_approval'  => $needsApproval,
                    'approval_status'    => $needsApproval ? 'pending_review' : null,
                ]);

                $createdIds[] = $payment->id;
                if (!$proofPaymentId && $pmtMethod !== 'cash') {
                    $proofPaymentId = $payment->id;
                }

                // A tender awaiting approval is not settled money — keep it out of
                // the register aggregates until an admin approves it (mirrors
                // createSale). Its approval also gates the order status below.
                if ($needsApproval) {
                    $anyNeedsApproval = true;
                    continue;
                }
                $totalSales += $pmtAmount;
                if ($pmtIsCash)                                    $totalCash  += $pmtAmount;
                elseif (in_array($pmtMethod, ['card','card_paystack'])) $totalCard  += $pmtAmount;
                elseif ($pmtMethod === 'mpesa')                    $totalMpesa += $pmtAmount;
            }

            // Post this balance payment to THIS user's register — recorded whether
            // or not it included cash, so a non-cash balance payment isn't dropped.
            if ($totalSales > 0) {
                $register = CashRegister::where('outlet_id', $order->outlet_id)
                    ->where('opened_by', $request->user()->id)
                    ->where('status', 'open')
                    ->latest('opened_at')
                    ->first();
                // In the order's currency (Step 2), with the MON-3 ledger row.
                if ($register) {
                    app(\App\Services\Tills\TillDrawer::class)->take(
                        $register, (string) ($order->currency_code ?: 'KES'),
                        ['cash' => (float) $totalCash, 'card' => (float) $totalCard, 'mpesa' => (float) $totalMpesa],
                        $order->id, $request->user()->id,
                    );
                }
            }

            // $anyNeedsApproval was set per-payment in the loop above using the
            // per-method policy. If any tender needs approval the order CANNOT be
            // marked paid/completed regardless of how much money was submitted.

            // Also check any previously recorded pending approval payments on this order
            $existingPendingApproval = DB::table('payments')
                ->where('order_id', $order->id)
                ->where('requires_approval', true)
                ->where('approval_status', 'pending_review')
                ->exists();

            $hasPendingApproval = $anyNeedsApproval || $existingPendingApproval;

            if ($hasPendingApproval) {
                // Order stays in processing with payment_status = pending_approval
                // It will only advance once all payments are approved.
                $newPayStatus = 'pending_approval';
                $newStatus    = 'processing';
            } else {
                // Net collected across ALL settled payments (the ones just posted
                // are already inserted), so a balance payment on a prior deposit
                // correctly reaches 'paid' rather than being seen as 'partial'.
                $newPayStatus = $isDeposit ? 'deposit' : ($order->totalPaid() >= $order->total_amount - 0.01 ? 'paid' : 'partial');
                // Payment confirmed → 'confirmed' (not 'completed').
                // 'confirmed' means: payment received, order is real, fulfilment can begin.
                // 'completed' is set manually by staff after goods are handed over / shipped.
                $newStatus = match($newPayStatus) {
                    'paid'    => 'confirmed',
                    default   => 'processing',
                };
            }

            // Attach proof file inside the transaction so a storage failure rolls back cleanly.
            $hasProof = false;
            if ($request->hasFile('proof_of_payment') && $proofPaymentId) {
                $path = $request->file('proof_of_payment')->store("payment-proofs/{$order->id}", 'private');
                DB::table('payments')->where('id', $proofPaymentId)->update([
                    'proof_of_payment_path' => $path,
                    'proof_uploaded_at'     => now(),
                    'requires_approval'     => true,
                    'approval_status'       => 'pending_review',
                    'status'                => 'pending',
                    'updated_at'            => now(),
                ]);
                // When a proof is attached the order must stay on hold regardless
                // of what newPayStatus was computed above.
                $newPayStatus = 'pending_approval';
                $newStatus    = 'processing';
                $hasPendingApproval = true;
                $hasProof     = true;
            }

            $order->update([
                'payment_status' => $newPayStatus,
                'status'         => $newStatus,
                'payment_method' => $paymentsInput[0]['method'] ?? 'other',
                'completed_at'   => null,  // set by staff at handover, not by payment
                'deposit_amount' => $isDeposit ? $depositAmt : $order->deposit_amount,
            ]);

            // Fully paid → the goods actually leave the shelf: commit the reservation
            // (deduct the physical count) and mark the serialized units sold.
            if ($newPayStatus === 'paid') {
                PosInventoryService::commitForOrder($order, $request->user()->id);
                ProductSerialService::syncSoldForOrder($order);
            }

            DB::commit();

            try { NotificationService::orderPlaced($order->id, $order->order_number, $order->outlet_id); } catch (\Exception) {}

            // ── Per-payment notifications ─────────────────────────────────────
            // Keyed off the saved record (so proof-attach flips are respected):
            // a tender awaiting approval → approvals queue; cash / I&M → immediate
            // reconciliation notice. Gateway rails (mpesa/card) notify elsewhere.
            foreach (Payment::whereIn('id', $createdIds)->get() as $pmtModel) {
                $code = $pmtModel->payment_method;
                try {
                    if ($pmtModel->requires_approval) {
                        NotificationService::paymentApprovalRequired(
                            $pmtModel->id,
                            $pmtModel->payment_number,
                            $order->id,
                            $order->order_number,
                            (float) $pmtModel->amount,
                            $order->currency_code,
                            $order->customer_country_code ?? ''
                        );
                    } elseif ($isCashType($code)) {
                        NotificationService::paymentReceived(
                            $pmtModel->id,
                            $pmtModel->payment_number,
                            $order->id,
                            $order->order_number,
                            (float) $pmtModel->amount,
                            $order->currency_code,
                            $code
                        );
                    }
                } catch (\Exception) {}
            }

            try {
                ActivityLogService::log('pos_payment_recorded', $order, [
                    'order_number'    => $order->order_number,
                    'outlet_id'       => $order->outlet_id,
                    'amount_paid'     => $totalPaying,
                    'payment_methods' => collect($paymentsInput)->pluck('method')->unique()->values(),
                    'payment_status'  => $newPayStatus,
                    'is_deposit'      => $isDeposit,
                    'needs_approval'  => $hasPendingApproval,
                ]);
            } catch (\Exception) {}

            $needsApprovalResponse = $hasPendingApproval || $newPayStatus === 'pending_approval';
            $message = match(true) {
                $needsApprovalResponse => 'Payment submitted and awaiting admin approval. Order is on hold.',
                $newPayStatus === 'paid' => 'Payment recorded. Sale complete.',
                default => 'Payment recorded.',
            };

            return response()->json([
                'message'        => $message,
                'order'          => $this->transformSaleOrder($order->fresh(['items', 'payments'])),
                'change'         => round($primaryChange, 2),
                'payment_status' => $newPayStatus,
                'needs_approval' => $needsApprovalResponse,
                'proof_uploaded' => $hasProof,
            ], 200);

        } catch (\Throwable $e) {
            DB::rollBack();
            Log::error('POS recordPosPay failed', ['order_id' => $id, 'error' => $e->getMessage()]);
            return response()->json(['message' => 'Failed to record payment. Please try again.'], 500);
        }
    }

    private function transformSaleOrder(Order $order): array
    {
        $customerName = trim(
            ($order->customer_first_name ?? '') . ' ' . ($order->customer_last_name ?? '')
        ) ?: null;

        // Resolve cashier name from the user who created the order
        $cashierName = null;
        if ($order->created_by) {
            $cashier = \App\Models\User::find($order->created_by, ['id', 'first_name', 'last_name']);
            if ($cashier) {
                $cashierName = trim("{$cashier->first_name} {$cashier->last_name}") ?: null;
            }
        }

        // Resolve cash payment details (tendered / change) from payments relation
        $cashReceived   = null;
        $changeGiven    = null;
        $registerNumber = null;
        if ($order->relationLoaded('payments')) {
            $cashPmt = $order->payments->first(fn ($p) => $p->payment_method === 'cash');
            if ($cashPmt) {
                $cashReceived = $cashPmt->cash_received ? (float) $cashPmt->cash_received : null;
                $changeGiven  = $cashPmt->change_given  ? (float) $cashPmt->change_given  : null;
            }
        }

        // Resolve register for the cashier who created this order
        if ($order->outlet_id && $order->created_by) {
            $reg = CashRegister::where('outlet_id', $order->outlet_id)
                ->where('opened_by', $order->created_by)
                ->where('status', 'open')
                ->latest('opened_at')
                ->first(['id', 'register_name']);
            $registerNumber = $reg?->id ?? null;
        }

        return [
            'id'                => $order->id,
            'order_number'      => $order->order_number,
            'outlet_id'         => $order->outlet_id,
            'outlet_name'       => $order->outlet?->name,
            // FIX 3: expose customer_id so frontend can restore the exact DB link
            'customer_id'       => $order->customer_id ?? null,
            'customer_name'     => $customerName,
            'customer_phone'    => $order->customer_phone,
            'customer_email'    => $order->customer_email,
            // The sale's own currency (Step 5): the history drawer keeps each apart.
            'currency_code'     => strtoupper((string) ($order->currency_code ?: 'KES')),
            'cashier_name'      => $cashierName,
            'register_number'   => $registerNumber,
            'items'             => $order->items->map(fn ($i) => [
                'id'               => $i->id,
                'product_id'       => $i->product_id,
                'variant_id'       => $i->product_variant_id,
                'product_name'     => $i->product_name,
                'variant_name'     => $i->variant_name,
                'sku'              => $i->sku,
                'quantity'         => $i->quantity,
                'unit_price'       => (float) $i->unit_price,
                // FIX 1: return raw discount type + value — critical for lossless restore
                'discount_type'    => $i->discount_type ?? 'none',
                'discount_value'   => (float) ($i->discount_value ?? 0),
                'discount_amount'  => (float) $i->discount_amount,
                'tax_amount'       => (float) $i->tax_amount,
                'tax_rate'         => $i->product_id
                    ? round(TaxCalculationService::rateForProduct($i->product_id) * 100, 4)
                    : 0.0,
                'tax_name'         => $i->product_id
                    ? (TaxCalculationService::rateLabelForProduct($i->product_id) ?: null)
                    : null,
                'subtotal'         => (float) $i->total_price,
                // MTO restore — persisted as '__MTO__[|notes]' in the notes column
                'is_production'    => isset($i->notes) && str_starts_with($i->notes, '__MTO__'),
                'production_notes' => (isset($i->notes) && str_starts_with($i->notes, '__MTO__') && str_contains($i->notes, '|'))
                    ? substr($i->notes, strpos($i->notes, '|') + 1)
                    : null,
                // FIX 4: return structured measurement values for lossless MTO restore
                'measurement_values' => $i->measurement_values
                    ? (is_string($i->measurement_values)
                        ? json_decode($i->measurement_values, true)
                        : $i->measurement_values)
                    : null,
                'measurement_profile_snapshot' => $i->measurement_profile_snapshot,
            ])->values(),
            // Payments with approval status — used by FullInvoice and ThermalReceipt
            'payments' => $order->relationLoaded('payments')
                ? $order->payments->map(fn ($p) => [
                    'id'                 => $p->id,
                    'payment_method'     => $p->payment_method,
                    'amount'             => (float) $p->amount,
                    'currency_code'      => $p->currency_code,
                    'status'             => $p->status,
                    'approval_status'    => $p->approval_status,
                    'requires_approval'  => (bool) $p->requires_approval,
                    'provider_reference' => $p->provider_reference,
                    'reference'          => $p->provider_reference,
                    'cash_received'      => $p->cash_received ? (float) $p->cash_received : null,
                    'change_given'       => $p->change_given  ? (float) $p->change_given  : null,
                    'paid_at'            => $p->paid_at?->toIso8601String(),
                ])->values()
                : [],
            'subtotal'           => (float) $order->subtotal,
            'discount_amount'    => (float) $order->discount_amount,
            // FIX 2: return raw cart discount type + value for lossless restore
            'cart_discount_type'  => $order->cart_discount_type  ?? 'none',
            'cart_discount_value' => (float) ($order->cart_discount_value ?? 0),
            'tax_amount'          => (float) $order->tax_amount,
            'total'               => (float) $order->total_amount,
            // How much has already been collected and what's still owed — so the
            // POS payment modal collects against the OUTSTANDING balance (net of
            // prior deposits/part-payments), never the full total again.
            'amount_paid'         => round((float) $order->totalPaid(), 2),
            'outstanding'         => round((float) $order->outstandingBalance(), 2),
            'currency_code'       => $order->currency_code ?? 'KES',
            'prices_include_tax'  => (bool) ($order->prices_include_tax ?? false),
            'payment_method'      => $order->payment_method,
            'payment_status'      => $order->payment_status,
            'payment_reference'   => null,
            'cash_received'       => $cashReceived,
            'change_given'        => $changeGiven,
            'status'              => $order->status,
            'notes'               => $order->notes,
            'created_at'          => $order->created_at->toIso8601String(),
            // Phase 4B part 2: void / refund requests on this sale still
            // waiting for a signature, so the till shows them as pending.
            'pending_reversals'   => app(TillReversals::class)->pendingForOrder($order->id),
        ];
    }
}
