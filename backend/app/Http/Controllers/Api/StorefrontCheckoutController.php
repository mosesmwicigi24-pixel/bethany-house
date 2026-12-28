<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Mail\StorefrontOrderReceiptMail;
use App\Models\Customer;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\Product;
use App\Models\OrderShipment;
use App\Models\ProductionOrder;
use App\Models\ProductVariant;
use App\Services\ActivityLogService;
use App\Services\CurrencyPricing;
use App\Services\NotificationService;
use App\Services\TaxCalculationService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use App\Support\ServerError;
use App\Support\OrderDuplicateGuard;

/**
 * Guest checkout bridge for the customer-facing storefront.
 *
 * The authenticated /checkout flow requires a registered customer and a
 * server-side cart; the storefront needed a single public endpoint that
 * accepts a complete order — items, guest customer details and structured
 * made-to-order measurements — in one POST. This controller:
 *
 *   • resolves currency exactly like Order::resolveCurrency (KE→KES, else
 *     USD), validated against active currencies with the same fallback as
 *     OrderController::checkout();
 *   • prices lines from product-level product_prices rows for that currency
 *     via CurrencyPricing — the shop's own row for the currency, else the base
 *     row converted at the configured rate, else a 422 (never the base figure
 *     relabelled, which silently overcharges by the exchange rate);
 *   • creates the order with order_type='online' plus a payment token, so
 *     the customer lands on the normal /pay/{token} page (M-Pesa/Paystack);
 *   • for producible lines, validates the submitted measurements against
 *     the product's measurement template and RAISES the production order
 *     immediately (draft status via ProductionOrder::boot), linking
 *     order_items.production_order_id both ways;
 *   • is idempotent on client_request_id (same key → same order).
 *
 * Deliberately NOT done here: inventory deduction/reservation. Guest orders
 * are unpaid at creation; stock is checked for availability (when the
 * product tracks inventory) but committed by staff on confirmation, the
 * same trust boundary as phone/WhatsApp orders. Shipping is 0 with a
 * shipping_fee_note — Nairobi fees / international freight are confirmed
 * on dispatch.
 *
 * Because no stock moves, the order's three reservation flags
 * (stock_reserved_at / stock_committed_at / stock_unwound_at) are all left
 * null, and that is the truthful answer to "did this order draw stock?" —
 * void/cancel therefore correctly restore nothing. Do not stamp a flag here
 * without also moving stock; the two must always agree.
 */
class StorefrontCheckoutController extends Controller
{
    public function store(Request $request)
    {
        // A cart built before the 2026_30_07 slug cleanup can carry an old slug;
        // remap through product_slug_redirects BEFORE validation (whose
        // exists:products,slug rule would otherwise reject the whole order).
        $items = $request->input('items');
        if (is_array($items)) {
            $slugs = collect($items)->pluck('slug')->filter()->unique()->values();
            if ($slugs->isNotEmpty()) {
                $redirects = DB::table('product_slug_redirects')
                    ->join('products', 'products.id', '=', 'product_slug_redirects.product_id')
                    ->whereIn('old_slug', $slugs)
                    ->pluck('products.slug', 'old_slug');
                if ($redirects->isNotEmpty()) {
                    foreach ($items as $i => $item) {
                        if (isset($item['slug'], $redirects[$item['slug']])) {
                            $items[$i]['slug'] = $redirects[$item['slug']];
                        }
                    }
                    $request->merge(['items' => $items]);
                }
            }
        }

        $validated = $request->validate([
            'client_request_id'      => 'nullable|string|max:100',
            'duplicate_confirmation' => 'nullable|string|max:100',
            'preview'                => 'sometimes|boolean',
            'quote_token'            => 'nullable|string|max:96|regex:/^[0-9]{1,12}\.[a-f0-9]{64}$/',
            'country_code'           => 'nullable|string|size:2',
            'customer.first_name'    => 'required|string|max:100',
            'customer.last_name'     => 'required|string|max:100',
            'customer.phone'         => 'required|string|max:20',
            'customer.email'         => 'nullable|email|max:255',
            'customer.church'        => 'nullable|string|max:255',
            'delivery.method'        => 'required|in:delivery,pickup',
            'delivery.address'       => 'required_if:delivery.method,delivery|nullable|string|max:255',
            'delivery.city'          => 'nullable|string|max:100',
            'payment_method'         => 'required|in:mpesa,card,cash_on_delivery',
            'notes'                  => 'nullable|string|max:5000',
            'items'                  => 'required|array|min:1|max:50',
            'items.*.slug'           => 'required|string|exists:products,slug',
            'items.*.quantity'       => 'required|integer|min:1|max:500',
            'items.*.measurements'   => 'nullable|array|max:30',
            'items.*.measurements.*' => 'nullable|string|max:50',
            'items.*.measurement_profile' => 'nullable|in:men,ladies',
            'items.*.measurement_profile_version' => 'nullable|string|regex:/^[a-f0-9]{64}$/',
            'items.*.size'           => 'nullable|string|max:30',
            'items.*.variant_id'     => 'nullable|integer|exists:product_variants,id',
        ]);

        // Rollout telemetry is an event count, not a unique-client count.
        // It intentionally contains no request/customer identifiers. Invalid
        // or throttled requests may not reach this point, and silent/offline
        // clients cannot be inferred from an absence of events.
        $legacyFinal = empty($validated['preview']) && empty($validated['quote_token']);
        if ($legacyFinal) $this->observeLegacy('storefront_legacy_final_attempt');

        // ── Idempotency: same client_request_id → same order ─────────────────
        if (empty($validated['preview']) && !empty($validated['client_request_id'])) {
            $existing = Order::withoutViewerScope()->where('client_request_id', $validated['client_request_id'])->first();
            if ($existing) {
                if ($legacyFinal) $this->observeLegacy('storefront_legacy_idempotent_replay');
                return $this->replayOrder($existing, $validated['customer']['phone']);
            }
        }

        // ── Currency from country — the one rule (SellableCurrency::forCustomer) ─
        $countryCode     = strtoupper($validated['country_code'] ?? \App\Support\SellableCurrency::homeCountry());
        $currency        = \App\Support\SellableCurrency::forCustomer($countryCode);
        $isInternational = \App\Support\SellableCurrency::isForeign($countryCode);

        // ── Load & vet products, price lines ─────────────────────────────────
        // Server-authoritative discounts: the same resolver that overlays the
        // storefront's displayed sale_price also drives the CHARGED discount, so
        // shelf price and charged price can never diverge.
        $promoService  = new \App\Services\PromotionService();
        $totalDiscount = 0.0;
        $lines = [];
        foreach ($validated['items'] as $index => $item) {
            $product = Product::published()
                ->with(['translations', 'prices' => fn ($q) => $q->whereNull('product_variant_id')])
                ->where('slug', $item['slug'])
                ->first();

            if (!$product) {
                return response()->json([
                    'message' => "Product '{$item['slug']}' is not available",
                ], 422);
            }

            // Resolve a chosen variant (storefront shows variants as their own
            // products). Its price/name/sku take over for the line.
            $variant = null;
            if (!empty($item['variant_id'])) {
                $variant = ProductVariant::with('prices')
                    ->where('id', $item['variant_id'])
                    ->where('product_id', $product->id)
                    ->where('is_active', true)
                    ->first();
                if (!$variant) {
                    return response()->json([
                        'message' => "The selected option is no longer available for '{$item['slug']}'",
                    ], 422);
                }
            } elseif ($product->product_type === 'variable') {
                // New quoted clients must select an option. During the staged
                // rollout, old open storefront tabs still invent a successful
                // order on any 422, so retain their preexisting parent-price
                // behavior until legacy clients have drained. This is a
                // temporary compatibility risk, not variant-price parity.
                if (!empty($validated['preview']) || !empty($validated['quote_token'])) {
                    $hasOptions = $product->variants()->where('is_active', true)->exists();
                    return response()->json([
                        'message' => $hasOptions
                            ? "Choose an available option for '{$item['slug']}' before checking out."
                            : "No options are currently available for '{$item['slug']}'.",
                    ], 422);
                }
                // Attempt counter for rollout monitoring; never log customer
                // details, request bodies, addresses or payment identifiers.
                $this->observeLegacy('storefront_legacy_variable_without_variant_attempt', [
                    'product_id' => $product->id,
                ]);
            }

            $priceRows = $variant ? $variant->prices : $product->prices;
            $price     = CurrencyPricing::priceIn($priceRows, $currency, $product->id, $variant?->id);
            if (!$price) {
                $name = $product->translations->first()?->name ?? $item['slug'];

                return response()->json([
                    'message' => CurrencyPricing::unpriceableReason($name, $currency),
                ], 422);
            }

            $measurements = $this->cleanMeasurements($item['measurements'] ?? []);
            $size         = trim((string) ($item['size'] ?? ''));
            $profileSnapshot = null;

            // A producible product is sold two ways: ready-made (a size, or
            // no customisation at all -> stocked line) and made-to-measure
            // (measurements supplied -> production line). Only lines that
            // actually carry measurements go to production.
            $profile = $item['measurement_profile'] ?? null;
            if (!$profile && !empty($item['measurement_profile_version'])) {
                return response()->json(['message' => 'Choose a measurement sheet.'], 422);
            }
            if ($profile && (!$product->is_producible || empty($item['measurement_profile_version']))) {
                return response()->json(['message' => 'Choose a configured measurement sheet and reload its version.'], 422);
            }
            $isCustom = $product->is_producible && (!empty($measurements) || $profile !== null);

            if ($isCustom) {
                if ($profile) {
                    $result = \App\Support\MeasurementProfiles::snapshot($product, $profile, $item['measurement_profile_version'], $measurements);
                    if (isset($result['error'])) {
                        $body = ['message' => $result['error']];
                        // This branch runs before this request writes any customer
                        // or order data; clients may safely ask for a new sheet.
                        if ($result['status'] === 409) $body['code'] = 'MEASUREMENT_SHEET_CHANGED';
                        return response()->json($body, $result['status']);
                    }
                    $measurements = $result['values'];
                    $profileSnapshot = $result['snapshot'];
                } else {
                    $missing = $this->missingRequiredMeasurements($product, $measurements);
                    if (!empty($missing)) {
                        return response()->json([
                            'message' => "Missing required measurements for '{$item['slug']}': " . implode(', ', $missing),
                        ], 422);
                    }
                }
            } elseif ($product->inventoryItems()->exists()
                && $product->getAvailableStock() < $item['quantity']) {
                $name = $product->translations->first()?->name ?? $item['slug'];
                return response()->json([
                    'message' => "Insufficient stock for {$name}",
                ], 422);
            }

            // Charge the current selling price (a manual sale if any) minus the
            // active promotion — resolved on the server, never sent by the client.
            $regular   = $price['regular_price'];
            $effective = $price['effective_price'];   // honours a manual sale_price
            $promo     = $promoService->promotionFor($product);
            $finalUnit = $promo ? $promoService->discountedUnit($effective, $promo) : $effective;
            $qty       = (int) $item['quantity'];
            // The line discount captures BOTH any manual sale and the promotion,
            // measured against the regular list price (which stays the unit_price).
            $lineDiscount   = round(max(0, $regular - $finalUnit) * $qty, 2);
            $totalDiscount += $lineDiscount;

            $lines[] = [
                'product'         => $product,
                'variant'         => $variant,
                'quantity'        => $qty,
                'unit_price'      => $regular,
                'effective_unit_price' => $finalUnit,
                'measurements'    => $isCustom ? $measurements : [],
                'measurement_profile_snapshot' => $profileSnapshot,
                'size'            => $size,
                // TaxCalculationService line shape (mirrors checkout()):
                'product_id'      => $product->id,
                'discount_amount' => $lineDiscount,
            ];
        }

        // Charge pass: real per-line discounts flow into subtotal/tax/total_gross.
        $taxCalc = TaxCalculationService::calculateOrder(array_map(fn ($l) => [
            'product_id'      => $l['product_id'],
            'unit_price'      => $l['unit_price'],
            'quantity'        => $l['quantity'],
            'discount_amount' => $l['discount_amount'],
        ], $lines));
        // Pre-discount pass: the list subtotal, so the order header reads the
        // standard way (subtotal − discount + tax = total), like the POS path.
        $taxPre = TaxCalculationService::calculateOrder(array_map(fn ($l) => [
            'product_id'      => $l['product_id'],
            'unit_price'      => $l['unit_price'],
            'quantity'        => $l['quantity'],
            'discount_amount' => 0,
        ], $lines));
        $taxInclusive  = $taxCalc['tax_inclusive'];
        $totalDiscount = round($totalDiscount, 2);
        $totalAmount   = $taxCalc['total_gross']; // shipping confirmed later, see class doc

        $delivery = $validated['delivery'];
        $isPickup = $delivery['method'] === 'pickup';
        $shippingNote = $isPickup ? null : ($countryCode === 'KE'
            ? 'Storefront guest order — Nairobi delivery fee confirmed on dispatch (free over KES 2,000)'
            : 'International order — freight quoted before dispatch');
        $quoteShippingNote = $isPickup ? null : ($countryCode === 'KE'
            ? 'Delivery charges will be confirmed later and are not included in this total.'
            : 'International shipping will be quoted later and is not included in this total.');

        // Both preview and submission use the exact same server-side pricing
        // and tax calculation. The signed snapshot is compared before any CRM
        // or order writes; the compared values are the ones persisted below.
        // A later catalogue change therefore cannot change this order's price.
        $quoteLines = [];
        foreach ($lines as $index => $line) {
            $quoteLines[] = [
                'product_id' => $line['product']->id,
                'slug' => $line['product']->slug,
                'variant_id' => $line['variant']?->id,
                'product_name' => $line['product']->translations->first()?->name ?? $line['product']->slug,
                'variant_name' => $line['variant']?->variant_name,
                'sku' => $line['variant']?->sku ?? $line['product']->sku,
                'quantity' => $line['quantity'],
                'regular_unit_price' => $line['unit_price'],
                'effective_unit_price' => $line['effective_unit_price'],
                'tax_amount' => $taxCalc['lines'][$index]['tax_amount'],
                'total_price' => $taxCalc['lines'][$index]['subtotal_gross'],
            ];
        }
        $quote = [
            'currency_code' => $currency, 'lines' => $quoteLines,
            'subtotal' => $taxPre['subtotal'], 'discount_amount' => $totalDiscount,
            'tax_amount' => $taxCalc['total_tax'], 'total_amount' => $totalAmount,
            'prices_include_tax' => $taxInclusive, 'shipping_amount' => 0,
            'shipping_fee_note' => $quoteShippingNote,
        ];
        // The request ID is reserved for idempotency at submission. All other
        // validated customer, delivery and item data is bound to the quote.
        $quoteInputs = $validated;
        unset($quoteInputs['preview'], $quoteInputs['quote_token'], $quoteInputs['client_request_id'], $quoteInputs['duplicate_confirmation']);
        if (!empty($validated['preview'])) {
            $expires = now()->getTimestamp() + 300;
            $quote['expires_at'] = \Carbon\Carbon::createFromTimestampUTC($expires)->toIso8601String();
            return response()->json([
                'quote' => $quote,
                'quote_token' => $expires . '.' . $this->quoteSignature($expires, $quoteInputs, $quote),
            ])->header('Cache-Control', 'no-store');
        }
        if (!empty($validated['quote_token'])) {
            [$expires, $signature] = explode('.', $validated['quote_token'], 2);
            $expires = (int) $expires;
            $quote['expires_at'] = \Carbon\Carbon::createFromTimestampUTC($expires)->toIso8601String();
            if ($expires <= now()->getTimestamp() || $expires > now()->getTimestamp() + 300
                || !hash_equals($this->quoteSignature($expires, $quoteInputs, $quote), $signature)) {
                return response()->json([
                    'code' => 'PRICE_CHANGED',
                    'message' => 'Your order details or prices have changed or the quote has expired. Please review a fresh quote.',
                ], 422)->header('Cache-Control', 'no-store');
            }
        }

        $prefix      = DB::table('settings')->where('key', 'order_prefix')->value('value') ?? 'ORD-';
        $orderNumber = $prefix . strtoupper(Str::random(8));
        while (Order::withoutViewerScope()->where('order_number', $orderNumber)->exists()) {
            $orderNumber = $prefix . strtoupper(Str::random(8));
        }

        $paymentToken = hash_hmac('sha256', $orderNumber . now()->toISOString() . Str::random(8), config('app.key'));

        $cust     = $validated['customer'];

        DB::beginTransaction();
        try {
            $phone = OrderDuplicateGuard::phone($cust['phone']);
            OrderDuplicateGuard::lock($phone);
            // Same-key retries that started at the same time meet again under
            // the lock, before a second customer/order/production write.
            if (!empty($validated['client_request_id'])) {
                $replay = Order::withoutViewerScope()->where('client_request_id', $validated['client_request_id'])->first();
                if ($replay) {
                    DB::rollBack();
                    return $this->replayOrder($replay, $cust['phone']);
                }
            }
            $basket = array_map(fn ($line) => [
                'product_id' => $line['product']->id,
                'variant_id' => $line['variant']?->id,
                'quantity' => $line['quantity'],
                'size' => $line['size'],
                'measurements' => $line['measurements'],
                'profile' => $line['measurement_profile_snapshot']['profile'] ?? null,
                'made_to_order' => !empty($line['measurements']),
            ], $lines);
            $duplicate = OrderDuplicateGuard::challenge(
                $phone, $basket, $validated['client_request_id'] ?? '',
                hash('sha256', json_encode($quoteInputs, JSON_THROW_ON_ERROR)),
                $validated['duplicate_confirmation'] ?? null,
            );
            if ($duplicate) {
                DB::rollBack();
                return response()->json($duplicate, 409)->header('Cache-Control', 'no-store');
            }
            // Recheck the exact selected sheets under row locks before any CRM
            // or order write. A product may have changed after quote validation.
            $profiledLines = collect($lines)->filter(fn ($line) => $line['measurement_profile_snapshot'] !== null);
            $profiledIds = $profiledLines->map(fn ($line) => (int) $line['product']->id)->unique()->sort()->values();
            $lockedProducts = Product::whereIn('id', $profiledIds)->orderBy('id')->lockForUpdate()->get()->keyBy('id');
            foreach ($profiledLines as $line) {
                $snapshot = $line['measurement_profile_snapshot'];
                $current = $lockedProducts->get((int) $line['product']->id);
                $fields = $current ? \App\Support\MeasurementProfiles::sheets($current->measurement_profiles)[$snapshot['profile']] : null;
                if (!$current || !$current->is_producible || $fields === null
                    || !hash_equals(\App\Support\MeasurementProfiles::version($fields), $snapshot['version'])) {
                    DB::rollBack();
                    return response()->json([
                        'code' => 'MEASUREMENT_SHEET_CHANGED',
                        'message' => 'The measurement sheet changed. Reload and review your measurements.',
                    ], 409);
                }
            }
            // ── CRM: find or create the customer record ───────────────────────
            $customer = Customer::where('phone', $cust['phone'])->first();
            if (!$customer) {
                $phone = \App\Support\Phone::forStorage($cust['phone']);
                if (preg_match('/^\+[1-9][0-9]{8,14}$/', $phone ?? '')) {
                    $matches = Customer::whereRaw('normalize_phone(phone) = ?', [$phone])->limit(2)->get();
                    $customer = $matches->count() === 1 ? $matches->first() : null;
                }
            }
            if (!$customer) {
                $customer = Customer::create([
                    'first_name'         => $cust['first_name'],
                    'last_name'          => $cust['last_name'],
                    'phone'              => $cust['phone'],
                    'email'              => $cust['email'] ?? null,
                    'preferred_currency' => $currency,
                    'notes'              => !empty($cust['church']) ? "Church/parish: {$cust['church']}" : null,
                ]);
            }

            $order = Order::create([
                'order_number'             => $orderNumber,
                'client_request_id'        => $validated['client_request_id'] ?? null,
                'user_id'                  => null,
                'order_type'               => 'online',
                'sales_bucket'             => 'web',
                'source_channel'           => 'website',
                'status'                   => 'pending',
                'currency_code'            => $currency,
                'customer_country_code'    => $countryCode,
                'is_international'         => $isInternational,
                'subtotal'                 => $taxPre['subtotal'],
                'discount_amount'          => $totalDiscount,
                'tax_amount'               => $taxCalc['total_tax'],
                'prices_include_tax'       => $taxInclusive,
                'shipping_amount'          => 0,
                'shipping_fee_overridden'  => false,
                'shipping_fee_note'        => $shippingNote,
                'total_amount'             => $totalAmount,
                'delivery_type'            => $delivery['method'],
                'payment_method'           => $validated['payment_method'],
                'customer_email'           => $cust['email'] ?? null,
                'customer_phone'           => $cust['phone'],
                'customer_first_name'      => $cust['first_name'],
                'customer_last_name'       => $cust['last_name'],
                'shipping_address_line1'   => $delivery['address'] ?? null,
                'shipping_city'            => $delivery['city'] ?? null,
                'shipping_country_code'    => $countryCode,
                'notes'                    => $validated['notes'] ?? null,
                'customer_notes'           => $this->customerNotes($cust, $lines),
                'payment_token'            => $paymentToken,
                'payment_token_expires_at' => now()->addHours(72),
                'ip_address'               => $request->ip(),
                'user_agent'               => $request->userAgent(),
            ]);

            foreach ($lines as $index => $line) {
                $product = $line['product'];
                $lineTax = $taxCalc['lines'][$index] ?? ['tax_amount' => 0, 'subtotal_gross' => $line['unit_price'] * $line['quantity']];

                $variant = $line['variant'];
                $baseName = $product->translations->first()?->name ?? $line['product']->slug;

                $orderItem = OrderItem::create([
                    'order_id'           => $order->id,
                    'product_id'         => $product->id,
                    'product_variant_id' => $variant?->id,
                    'product_name'       => $variant ? "{$baseName} — {$variant->variant_name}" : $baseName,
                    'variant_name'       => $variant?->variant_name,
                    'sku'                => $variant?->sku ?? $product->sku,
                    'quantity'        => $line['quantity'],
                    'unit_price'      => $line['unit_price'],
                    // COGS: snapshot per-unit cost (KES) at time of sale.
                    ...app(\App\Services\CostResolver::class)->columns($product->id, $variant?->id),
                    'discount_amount' => $line['discount_amount'],
                    'tax_amount'      => $lineTax['tax_amount'],
                    'total_price'     => $lineTax['subtotal_gross'],
                    'measurement_values' => !empty($line['measurements']) ? json_encode($line['measurements']) : null,
                    'measurement_profile_snapshot' => $line['measurement_profile_snapshot'],
                    'notes'           => !empty($line['measurements'])
                        ? 'Measurements: ' . $this->measurementsToText($line['measurements'])
                        : ($line['size'] !== '' ? "Ready-made — Size {$line['size']}" : null),
                ]);

                if (!empty($line['measurements'])) {
                    // requires_production is intentionally not mass-assignable
                    $orderItem->requires_production = true;

                    $productionOrder = ProductionOrder::create([
                        'is_customer_order' => true,
                        'customer_id'       => $customer->id,
                        'customer_order_id' => $order->id,
                        'order_item_id'     => $orderItem->id,
                        'product_id'        => $product->id,
                        'product_variant_id' => $variant?->id,
                        'quantity'          => $line['quantity'],
                        'priority'          => 'normal',
                        'due_date'          => now()->addDays(7),
                        'measurements'      => $line['measurements'] ?: null,
                        'notes'             => "Storefront order {$order->order_number}"
                            . (!empty($cust['church']) ? " — {$cust['church']}" : ''),
                    ]);

                    $orderItem->production_order_id = $productionOrder->id;
                }

                $orderItem->save();
            }

            DB::commit();
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to create order');
        }

        if ($legacyFinal) $this->observeLegacy('storefront_legacy_order_created');

        try {
            NotificationService::orderPlaced($order->id, $order->order_number);
        } catch (\Throwable $e) {
            // The order exists — a notification failure must not fail the request.
        }
        if (!empty($cust['email'])) {
            try {
                Mail::to($cust['email'])->send(new StorefrontOrderReceiptMail($order, $this->paymentLink($paymentToken)));
            } catch (\Throwable $e) {
                // Receipt email is best-effort — never fail the order for it.
            }
        }
        ActivityLogService::log('created', $order, [
            'order_number'     => $order->order_number,
            'total'            => $order->total_amount,
            'currency'         => $order->currency_code,
            'channel'          => 'online',
            'source'           => 'storefront-guest',
            'is_international' => $isInternational,
        ]);

        return response()->json([
            'message'      => 'Order placed successfully',
            'order'        => $this->orderSummary($order),
            'payment_link' => $this->paymentLink($paymentToken),
        ], 201);
    }

    private function replayOrder(Order $order, string $phone)
    {
        $submitted = OrderDuplicateGuard::phone($phone) ?? trim($phone);
        $stored = OrderDuplicateGuard::phone($order->customer_phone) ?? trim((string) $order->customer_phone);
        if (!hash_equals($stored, $submitted)) {
            return response()->json(['code' => 'REQUEST_ID_CONFLICT',
                'message' => 'This checkout request cannot be reused.'], 409)->header('Cache-Control', 'no-store');
        }
        return response()->json([
            'message' => 'Order already placed',
            'order' => $this->orderSummary($order),
            'payment_link' => $order->isPayable() ? $this->paymentLink($order->payment_token) : null,
        ], 200)->header('Cache-Control', 'no-store');
    }

    /** Non-identifying rollout telemetry must never prevent a checkout. */
    private function observeLegacy(string $event, array $context = []): void
    {
        try {
            \Illuminate\Support\Facades\Log::notice($event, $context);
        } catch (\Throwable $e) {
            // Fixed text only: logger failures must neither expose the request
            // nor turn a successfully created order into an ambiguous failure.
            error_log('Storefront legacy telemetry unavailable.');
        }
    }

    /** Sign the validated request and the exact server-resolved order amounts. */
    private function quoteSignature(int $expires, array $inputs, array $quote): string
    {
        $key = (string) config('app.key');
        if ($key === '') {
            throw new \RuntimeException('Storefront quote signing is not configured.');
        }
        $material = json_encode([$expires, $inputs, $quote], JSON_THROW_ON_ERROR | JSON_PRESERVE_ZERO_FRACTION);
        $quoteKey = hash_hmac('sha256', 'bethany-storefront-quote-v1', $key, true);
        return hash_hmac('sha256', $material, $quoteKey);
    }

    /** Drop empty values, trim keys/values, cap lengths. */
    private function cleanMeasurements(array $raw): array
    {
        $clean = [];
        foreach ($raw as $k => $v) {
            $k = trim((string) $k);
            $v = trim((string) $v);
            if ($k !== '' && $v !== '') {
                $clean[mb_substr($k, 0, 100)] = mb_substr($v, 0, 50);
            }
        }
        return $clean;
    }

    /** Names of required template fields the submission is missing. */
    private function missingRequiredMeasurements(Product $product, array $measurements): array
    {
        $missing = [];
        foreach ($product->measurements ?? [] as $field) {
            if (!empty($field['required']) && empty($measurements[$field['name'] ?? ''])) {
                $missing[] = $field['name'];
            }
        }
        return $missing;
    }

    private function measurementsToText(array $m): string
    {
        return implode(', ', array_map(fn ($k) => "{$k}: {$m[$k]}", array_keys($m)));
    }

    /** Staff-facing summary on the order itself. */
    private function customerNotes(array $cust, array $lines): ?string
    {
        $parts = [];
        if (!empty($cust['church'])) {
            $parts[] = "Church/parish: {$cust['church']}";
        }
        foreach ($lines as $line) {
            $name = $line['product']->translations->first()?->name ?? $line['product']->slug;
            if (!empty($line['measurements'])) {
                $parts[] = "MADE TO ORDER — {$name} ×{$line['quantity']} — " . $this->measurementsToText($line['measurements']);
            } elseif (($line['size'] ?? '') !== '') {
                $parts[] = "READY-MADE — {$name} ×{$line['quantity']} — Size {$line['size']}";
            }
        }
        return $parts ? implode("\n", $parts) : null;
    }

    private function orderSummary(Order $order): array
    {
        return [
            'id'             => $order->id,
            'order_number'   => $order->order_number,
            'status'         => $order->status,
            'payment_status' => $order->payment_status,
            'currency_code'  => $order->currency_code,
            'total_amount'   => $order->total_amount,
            'payment_token'  => $order->payment_token,
        ];
    }

    /**
     * Public order status for the storefront's live receipt page, keyed by
     * the unguessable payment token. Returns payment status, the issued
     * invoice number and — once staff ship — the public tracking link, so
     * the customer's receipt turns into a live order tracker.
     */
    public function status(string $token)
    {
        $order = Order::where('payment_token', $token)->first();
        if (!$order) {
            return response()->json(['message' => 'Order not found'], 404);
        }

        $shipment = OrderShipment::where('order_id', $order->id)
            ->orderByDesc('id')
            ->first();

        $invoice = $order->invoiceDocument()->first();

        return response()->json([
            'order_number'   => $order->order_number,
            'status'         => $order->status,
            'payment_status' => $order->payment_status,
            'currency_code'  => $order->currency_code,
            'total_amount'   => $order->total_amount,
            'invoice_number' => $invoice?->number,
            // A dead order offers no pay-link (Order::isPayable).
            'payment_link'   => $order->payment_status !== 'paid' && $order->isPayable() ? $this->paymentLink($order->payment_token) : null,
            'shipment'       => $shipment ? [
                'status'                  => $shipment->status,
                'carrier'                 => $shipment->carrier,
                'tracking_number'         => $shipment->tracking_number,
                'tracking_url'            => $shipment->tracking_token ? $shipment->trackingPageUrl() : null,
                'shipped_at'              => $shipment->shipped_at,
                'estimated_delivery_date' => $shipment->estimated_delivery_date,
            ] : null,
        ]);
    }

    private function paymentLink(?string $token): ?string
    {
        return $token ? rtrim(config('app.frontend_url'), '/') . "/pay/{$token}" : null;
    }
}
