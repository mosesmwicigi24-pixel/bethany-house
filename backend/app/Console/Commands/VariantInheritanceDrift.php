<?php

namespace App\Console\Commands;

use App\Services\CurrencyPricing;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

/** Read-only: never infer or rewrite historical variant price decisions. */
class VariantInheritanceDrift extends Command
{
    protected $signature = 'prices:variant-inheritance-drift';
    protected $description = 'Count inherited variant currency rows without a matching parent row; does not change prices.';

    public function handle(): int
    {
        $rows = DB::table('product_prices as vp')
            ->join('product_variants as v', 'v.id', '=', 'vp.product_variant_id')
            ->join('products as p', fn ($j) => $j->on('p.id', '=', 'v.product_id')->whereNull('p.deleted_at'))
            ->leftJoin('product_prices as master', fn ($j) => $j->on('master.product_id', '=', 'vp.product_id')
                ->on('master.currency_code', '=', 'vp.currency_code')->whereNull('master.product_variant_id'))
            ->where('v.price_override_mode', 'inherit')->where('vp.regular_price', '>', 0)->whereNull('master.id')
            ->get(['vp.product_id', 'vp.currency_code', 'vp.regular_price', 'vp.sale_price', 'vp.sale_start_date', 'vp.sale_end_date']);
        $different = 0; $unknown = 0;
        foreach ($rows as $row) {
            $parentRows = DB::table('product_prices')->where('product_id', $row->product_id)->whereNull('product_variant_id')->get();
            $parent = CurrencyPricing::priceIn($parentRows, $row->currency_code);
            $variant = CurrencyPricing::priceIn([$row], $row->currency_code);
            if (!$parent || !$variant) { $unknown++; continue; }
            if ($parent['regular_price'] !== $variant['regular_price'] || $parent['effective_price'] !== $variant['effective_price']) $different++;
        }
        $this->line('Inherited variant currency rows without a matching product row: ' . $rows->count());
        $this->line('Current direct price differs from product conversion: ' . $different);
        $this->line('Cannot compare because a conversion is missing: ' . $unknown);
        $this->line('No prices were changed. Review these rows before rollout.');
        return $different || $unknown ? self::FAILURE : self::SUCCESS;
    }
}
