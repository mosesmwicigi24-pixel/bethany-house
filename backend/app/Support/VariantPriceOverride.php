<?php

namespace App\Support;

use App\Models\ProductVariant;
use App\Models\User;
use App\Services\CurrencyPricing;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

/** Builds a complete, deterministic customer-price decision for one variant. */
final class VariantPriceOverride
{
    private static function fail(string $message): never
    {
        throw ValidationException::withMessages(['price_override' => $message]);
    }

    /** The material facts a signature is bound to; no secrets or costs in the proposal's displayed value. */
    public static function material(int $variantId, bool $lock = false): array
    {
        $v = ProductVariant::findOrFail($variantId);
        if ($lock) {
            DB::table('products')->where('id', $v->product_id)->whereNull('deleted_at')->lockForUpdate()->first(['id'])
                ?? self::fail('This product is no longer available.');
            // Lock the currency table against concurrent new rate rows as
            // well as changes to rows already read into the decision.
            if (DB::getDriverName() === 'pgsql') DB::statement('LOCK TABLE currencies IN SHARE MODE');
        }
        if ($lock) {
            DB::table('product_prices')->where('product_id', $v->product_id)->whereNull('product_variant_id')
                ->orderBy('id')->lockForUpdate()->get(['id']);
            $v = ProductVariant::whereKey($variantId)->lockForUpdate()->firstOrFail();
        }
        $q = DB::table('product_prices')->where('product_id', $v->product_id)
            ->where(fn ($q) => $q->whereNull('product_variant_id')->orWhere('product_variant_id', $variantId))
            ->orderBy('id');
        if ($lock) $q->lockForUpdate();
        $rows = $q->get(['id', 'product_variant_id', 'currency_code', 'regular_price', 'sale_price', 'sale_start_date', 'sale_end_date', 'cost_price']);
        $cq = DB::table('currencies')->orderBy('code');
        if ($lock) $cq->lockForUpdate();
        $currencies = $cq->get(['code', 'exchange_rate', 'is_base', 'is_active', 'priced_from', 'reporting_rate_to_kes']);
        return ['variant_id' => (int) $v->id, 'product_id' => (int) $v->product_id, 'mode' => $v->price_override_mode,
            'rows' => $rows->map(fn ($r) => (array) $r)->all(), 'currencies' => $currencies->map(fn ($r) => (array) $r)->all()];
    }

    public static function hash(array $material): string
    {
        return hash('sha256', json_encode($material, JSON_THROW_ON_ERROR | JSON_PRESERVE_ZERO_FRACTION));
    }

    private static function prices(array $material, bool $parent): array
    {
        $out = [];
        foreach ($material['rows'] as $r) {
            if (($r['product_variant_id'] === null) !== $parent) continue;
            $code = strtoupper($r['currency_code']);
            if (array_key_exists($code, $out)) {
                self::fail("Duplicate {$code} price rows need review before changing this variant's price.");
            }
            $out[$code] = [
                'regular_price' => number_format((float) $r['regular_price'], 2, '.', ''),
                'sale_price' => $r['sale_price'] === null ? null : number_format((float) $r['sale_price'], 2, '.', ''),
                'sale_start_date' => $r['sale_start_date'], 'sale_end_date' => $r['sale_end_date'],
            ];
        }
        ksort($out);
        return $out;
    }

    public static function state(array $material): array
    {
        $prices = self::prices($material, false);
        if ($material['mode'] === 'inherit') {
            // A parent row may have been added by a model writer that leaves
            // missing variant rows absent. Its explicit amount is still the
            // inherited selling price and must be the approval baseline.
            foreach (self::prices($material, true) as $code => $row) {
                if (!isset($prices[$code]) || (float) $prices[$code]['regular_price'] <= 0) $prices[$code] = $row;
            }
            ksort($prices);
        }
        return ['mode' => $material['mode'], 'prices' => $prices];
    }

    /** @return array{mode:string, prices:array, baseline:string} */
    public static function quote(array $material, array $input, User $maker): array
    {
        $mode = $input['mode'] ?? null;
        if (!in_array($mode, ['custom', 'inherit'], true)) self::fail('Choose a custom price or the product price.');
        $parent = self::prices($material, true);
        $own = self::prices($material, false);
        // When a variant inherits, empty or zero-price rows do not override a
        // usable product price. Use the same effective baseline for sale
        // confirmation as for the approval decision and catalogue pricing.
        $effective = $material['mode'] === 'inherit' ? self::state($material)['prices'] : $own;
        if (!isset($parent['KES']) || (float) $parent['KES']['regular_price'] <= 0) self::fail('Set a valid KES product price first.');
        if ($mode === 'inherit') {
            $desired = $parent;
            // Extra variant rows must not shadow conversion from the product;
            // zero means absent to CurrencyPricing while retaining any cost.
            foreach (array_diff(array_keys($own), array_keys($parent)) as $code) {
                $desired[$code] = ['regular_price' => '0.00', 'sale_price' => null, 'sale_start_date' => null, 'sale_end_date' => null];
            }
        } else {
            $kes = $input['kes_price'] ?? null;
            $clearSale = in_array($input['clear_sale'] ?? false, [true, 1, '1'], true);
            if (!is_numeric($kes) || !is_finite((float) $kes) || (float) $kes <= 0 || (float) $kes > 9999999999.99) {
                self::fail('Enter a KES price greater than zero.');
            }
            $kes = CustomerMoney::listPrice((float) $kes, 'KES');
            $codes = array_unique(array_merge(['KES'], array_keys($parent), array_keys($own),
                array_map(fn ($c) => strtoupper($c['code']), array_filter($material['currencies'], fn ($c) => (bool) $c['is_active']))));
            $byCode = [];
            foreach ($material['currencies'] as $c) $byCode[strtoupper($c['code'])] = $c;
            CurrencyPricing::forget();
            $amounts = ['KES' => $kes];
            foreach ($codes as $code) {
                if ($code === 'KES') continue;
                if (!CurrencyPricing::hasRate($code) || !CurrencyPricing::hasRate('KES')) self::fail("Set a customer exchange rate for {$code} before setting a custom variant price.");
                $amounts[$code] = CurrencyPricing::convert($kes, 'KES', $code);
            }
            // Currencies priced from a non-base currency follow that rounded
            // anchor, matching the product editor's autoPrice/followers rules.
            foreach ($codes as $code) {
                $anchor = strtoupper((string) ($byCode[$code]['priced_from'] ?? ''));
                if ($code === 'KES' || $anchor === '' || $anchor === CurrencyPricing::baseCode()) continue;
                $anchorFrom = strtoupper((string) ($byCode[$anchor]['priced_from'] ?? ''));
                if ($anchor === $code || ($anchorFrom !== '' && $anchorFrom !== CurrencyPricing::baseCode())) {
                    self::fail("The customer-rate chain for {$code} is invalid. Fix currency settings first.");
                }
                if (!CurrencyPricing::hasRate($anchor)) self::fail("Set a customer exchange rate for {$anchor} before setting a custom variant price.");
                $source = $amounts[$anchor] ?? CurrencyPricing::convert($kes, 'KES', $anchor);
                $amounts[$code] = $source === null ? null : CurrencyPricing::convert((float) $source, $anchor, $code);
            }
            $desired = [];
            foreach ($codes as $code) {
                $amount = $amounts[$code] ?? null;
                if ($amount === null || !is_finite((float) $amount) || $amount <= 0 || $amount > 9999999999.99) {
                    self::fail("The custom price cannot be represented in {$code}; check its customer exchange rate.");
                }
                $old = $effective[$code] ?? $parent[$code] ?? null;
                $sale = $old['sale_price'] ?? null;
                $end = $old['sale_end_date'] ?? null;
                $activeOrFuture = $sale !== null && ($end === null || \Carbon\Carbon::parse($end)->endOfDay()->gte(now()));
                $invalidExpired = $sale !== null && (float) $sale >= (float) $amount;
                if (($activeOrFuture || $invalidExpired) && !$clearSale) {
                    self::fail('This variant has a sale that conflicts with its custom price. Confirm that the variant sale may be cleared.');
                }
                $desired[$code] = ['regular_price' => number_format((float) $amount, 2, '.', ''),
                    'sale_price' => $clearSale ? null : $sale,
                    'sale_start_date' => $clearSale ? null : ($old['sale_start_date'] ?? null),
                    'sale_end_date' => $clearSale ? null : $end];
            }
        }
        ksort($desired);
        // Reset copies an already-authorized product sale verbatim, just as
        // ordinary inheritance does. A custom decision may not deepen a sale
        // without the maker's own authority.
        foreach ($mode === 'custom' ? $desired : [] as $code => $row) {
            $old = $own[$code] ?? null;
            if ($row['sale_price'] !== null && ($message = DiscountRule::salePriceRefusal($maker,
                (float) $row['regular_price'], (float) $row['sale_price'],
                $old ? (float) $old['regular_price'] : null, $old && $old['sale_price'] !== null ? (float) $old['sale_price'] : null))) {
                throw new \App\Exceptions\DiscountAboveMaximum('sale_price', $message);
            }
        }
        return ['mode' => $mode, 'prices' => $desired, 'baseline' => self::hash($material)];
    }
}
