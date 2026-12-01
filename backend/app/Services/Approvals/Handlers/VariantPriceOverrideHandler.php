<?php

namespace App\Services\Approvals\Handlers;

use App\Models\ChangeProposal;
use App\Models\ProductVariant;
use App\Models\User;
use App\Services\CurrencyPricing;
use App\Services\Neema\NeemaEventEmitter;
use App\Services\Storefront\StorefrontRevalidator;
use App\Support\CostBasis;
use App\Support\VariantPriceOverride;
use Illuminate\Http\Exceptions\HttpResponseException;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

/** One approval and one transaction for a variant's entire currency set. */
final class VariantPriceOverrideHandler extends ProposalHandler
{
    public function event(): string { return 'variant_price_override'; }
    public function subjectType(): string { return 'product_variant'; }
    public function title(): string { return 'Variant selling price'; }
    public function directEvent(): ?string { return 'selling_price_change_direct'; }
    public function unit(): string { return 'percent'; }
    public function makerPermissions(): array { return ['products.edit']; }

    /** A variant's price is changed by someone who may change its product (ProductEditGate). */
    public function refusalFor(\App\Models\User $maker, int $subjectId): ?string
    {
        $product = \App\Models\Product::find(ProductVariant::whereKey($subjectId)->value('product_id'));

        return $product ? \App\Support\ProductEditGate::refusal($maker, $product) : null;
    }
    public function fields(): array { return ['state' => 'Variant price']; }

    private function encode(array $state): string
    {
        return json_encode($state, JSON_THROW_ON_ERROR | JSON_PRESERVE_ZERO_FRACTION | JSON_UNESCAPED_SLASHES);
    }

    public function current(int $subjectId): ?array
    {
        if (!ProductVariant::whereKey($subjectId)->exists()) return null;
        return ['state' => $this->encode(VariantPriceOverride::state(VariantPriceOverride::material($subjectId)))];
    }

    public function label(int $subjectId): string
    {
        $v = ProductVariant::find($subjectId);
        return $v ? trim(($v->variant_name ?: 'Variant') . ' · ' . $v->sku) : 'Variant';
    }

    public function normalise(array $new, int $subjectId): array
    {
        // All proposal entry points must use the maker-aware method.
        throw ValidationException::withMessages(['price_override' => 'A maker is required for a variant price change.']);
    }

    public function normaliseForMaker(array $new, int $subjectId, User $maker): array
    {
        $material = VariantPriceOverride::material($subjectId);
        $quote = VariantPriceOverride::quote($material, $new, $maker);
        $current = VariantPriceOverride::state($material);
        if ($quote['mode'] === $current['mode'] && $quote['prices'] === $current['prices']) {
            return ['state' => $this->encode($current)];
        }
        return ['state' => $this->encode($quote)];
    }

    public function assertPreparedAgainst(array $live, array $new, int $subjectId): void
    {
        $material = VariantPriceOverride::material($subjectId);
        $decision = json_decode((string) ($new['state'] ?? '{}'), true, 32, JSON_THROW_ON_ERROR);
        // `current()` and quote() are separate reads in ProposalService.
        // Never measure a quote against an older price than it was built from.
        if (($live['state'] ?? null) !== $this->encode(VariantPriceOverride::state($material))
            || (isset($decision['baseline']) && !hash_equals($decision['baseline'], VariantPriceOverride::hash($material)))) {
            throw new HttpResponseException(response()->json([
                'message' => 'The product, variant or currency settings changed. Please try the price again.',
                'code' => 'VARIANT_PRICE_STALE',
            ], 409));
        }
    }

    public function measure(ChangeProposal $p): array
    {
        $material = VariantPriceOverride::material((int) $p->subject_id);
        $old = json_decode((string) $this->baseline($p, 'state', $p->changeset['state']['old'] ?? '{}'), true, 32, JSON_THROW_ON_ERROR);
        $new = json_decode((string) ($p->changeset['state']['new'] ?? '{}'), true, 32, JSON_THROW_ON_ERROR);
        $rows = collect($old['prices'] ?? [])->map(fn ($r, $code) => (object) (['currency_code' => $code] + $r));
        $newRows = collect($new['prices'] ?? [])->map(fn ($r, $code) => (object) (['currency_code' => $code] + $r));
        $cost = CostBasis::unitCostFor($material['product_id'], $material['variant_id']);
        if ($cost !== null && $cost <= 0) $cost = null;
        $currencies = collect($material['currencies'])->keyBy(fn ($c) => strtoupper($c['code']));
        $changes = [];
        $below = [];
        $unknownChange = false;
        $unknownCost = $cost === null;
        // A product edit by this maker can have moved an inherited variant in
        // the last day. Different proposal event types must not let a maker
        // split one material change into two individually-direct steps.
        $parentRowIds = collect($material['rows'])->filter(fn ($r) => $r['product_variant_id'] === null)->pluck('id');
        if ($p->maker_id && $parentRowIds->isNotEmpty() && ChangeProposal::where('event', 'selling_price_change')
            ->where('subject_type', 'product_price')->whereIn('subject_id', $parentRowIds)
            ->where('maker_id', $p->maker_id)->whereIn('status', [ChangeProposal::APPLIED, ChangeProposal::PENDING, ChangeProposal::SCHEDULED])
            ->where('created_at', '>=', now()->subDay())->exists()) {
            // Conservative: require a signature until a cross-event baseline
            // can be reconstructed for every currency without guessing.
            $unknownChange = true;
        }
        CurrencyPricing::forget();
        $codes = array_unique(array_merge(array_keys($old['prices'] ?? []), array_keys($new['prices'] ?? []),
            array_map(fn ($c) => strtoupper($c['code']), array_filter($material['currencies'], fn ($c) => (bool) $c['is_active']))));
        foreach ($codes as $code) {
            $r = $new['prices'][$code] ?? null;
            // A reset may remove the direct variant quote in a currency; the
            // actual selling price is then the conversion of remaining rows.
            // Judge that price too, rather than silently ignoring the change.
            if (!$r || (float) $r['regular_price'] <= 0) $r = CurrencyPricing::priceIn($newRows, $code);
            if (!$r || (float) $r['regular_price'] <= 0) {
                $unknownChange = true; $unknownCost = true; continue;
            }
            $previous = $old['prices'][$code] ?? null;
            if ($previous === null || (float) $previous['regular_price'] <= 0) {
                $previous = CurrencyPricing::priceIn($rows, $code);
            }
            if (!$previous || (float) $previous['regular_price'] <= 0) {
                $unknownChange = true;
            } else {
                $changes[$code] = self::changePct($previous['regular_price'], $r['regular_price']);
                $wasSale = isset($previous['sale_price']) && (float) $previous['sale_price'] > 0 ? (float) $previous['sale_price'] : null;
                $sale = isset($r['sale_price']) && (float) $r['sale_price'] > 0 ? (float) $r['sale_price'] : null;
                if ($sale !== null) {
                    $changes[$code] = max($changes[$code], $wasSale === null
                        ? round(((float) $r['regular_price'] - $sale) / (float) $r['regular_price'] * 100, 2)
                        : self::changePct($wasSale, $sale));
                }
            }
            $rate = $code === 'KES' ? 1.0 : (float) ($currencies->get($code)['reporting_rate_to_kes'] ?? 0);
            if ($cost === null || $rate <= 0) { $unknownCost = true; continue; }
            $lowest = $r['sale_price'] !== null && (float) $r['sale_price'] > 0
                ? min((float) $r['regular_price'], (float) $r['sale_price']) : (float) $r['regular_price'];
            $below[$code] = max(0.0, round(($cost - round($lowest * $rate, 2)) / $cost * 100, 2));
        }
        $worst = $below === [] ? null : max($below);
        return ['direct_basis' => $unknownChange || $changes === [] ? null : max($changes),
            'direct_ok' => !$unknownChange && !$unknownCost && $worst !== null && $worst <= 0,
            'band_basis' => $unknownCost ? null : $worst,
            'cost_kes' => $cost, 'currency_change_pct' => $changes, 'currency_below_cost_pct' => $below,
            'unknown_reason' => $unknownCost ? 'missing cost or reporting rate' : ($unknownChange ? 'missing current price' : null)];
    }

    public function context(ChangeProposal $p): array
    {
        return ['material' => VariantPriceOverride::material((int) $p->subject_id)];
    }

    public function apply(ChangeProposal $p, array $new, ?User $by): void
    {
        $decision = json_decode((string) ($new['state'] ?? '{}'), true, 32, JSON_THROW_ON_ERROR);
        $locked = VariantPriceOverride::material((int) $p->subject_id, true);
        if (!isset($decision['baseline']) || !hash_equals($decision['baseline'], VariantPriceOverride::hash($locked))) {
            throw new HttpResponseException(response()->json([
                'message' => 'The product, variant, cost or currency settings changed. Please propose the variant price again.',
                'code' => 'VARIANT_PRICE_STALE',
            ], 409));
        }
        $variant = ProductVariant::whereKey($p->subject_id)->firstOrFail();
        foreach ($decision['prices'] as $code => $figures) {
            $row = DB::table('product_prices')->where('product_id', $variant->product_id)
                ->where('product_variant_id', $variant->id)->where('currency_code', $code)->first();
            if ($row) {
                DB::table('product_prices')->where('id', $row->id)->update($figures + ['updated_at' => now()]);
            } else {
                DB::table('product_prices')->insert($figures + ['product_id' => $variant->product_id,
                    'product_variant_id' => $variant->id, 'currency_code' => $code, 'created_at' => now(), 'updated_at' => now()]);
            }
        }
        // Rows above are deliberately written together without per-row model
        // events. Notify downstream only after the transaction really commits;
        // otherwise readers can cache the old price, including on rollback.
        $variant->forceFill(['price_override_mode' => $decision['mode']])->saveQuietly();
        DB::afterCommit(static function (): void {
            // Bypass the ordinary observer debounce: another edit earlier in
            // this transaction may have consumed it before prices committed.
            NeemaEventEmitter::emitRaw([
                'id' => 'hub:catalog:' . Str::uuid(),
                'type' => 'catalog.updated',
            ]);
            StorefrontRevalidator::catalogChanged();
        });
    }

    public function link(ChangeProposal $p): ?string
    {
        $id = ProductVariant::whereKey($p->subject_id)->value('product_id');
        return $id ? "/catalogue/products/{$id}" : null;
    }

    public function formatValue(string $field, mixed $value, ChangeProposal $p): string
    {
        $state = json_decode((string) $value, true);
        if (!is_array($state)) return '—';
        $kes = $state['prices']['KES']['regular_price'] ?? null;
        return ($state['mode'] === 'custom' ? 'Custom' : 'Product price') . ($kes !== null ? ' · KES ' . number_format((float) $kes, 2) : '');
    }

    public function measureLine(ChangeProposal $p): ?string
    {
        // Generic approval summaries can be viewed by cost-blind makers.
        // Keep the exact cost-derived measure out of that shared text.
        return null;
    }
}
