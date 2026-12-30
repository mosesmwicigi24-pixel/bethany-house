<?php

namespace App\Console\Commands;

use App\Models\Product;
use App\Models\ProductPrice;
use App\Services\ActivityLogService;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Validator;
use RuntimeException;

class RecoverCatalogueMetadata extends Command
{
    protected $signature = 'catalog:recover-metadata
        {--manifest=- : Reviewed JSON file, or - for standard input}
        {--sha256= : Exact SHA-256 of the reviewed manifest}
        {--apply : Apply only the verified changes instead of previewing}';

    protected $description = 'Preview or recover exact unintended zero price rows and save reviewed catalogue metadata';

    public function handle(): int
    {
        try {
            $path = $this->option('manifest');
            $raw = $path === '-' ? stream_get_contents(STDIN) : file_get_contents($path);
            if (!is_string($raw) || hash('sha256', $raw) !== $this->option('sha256')) {
                throw new RuntimeException('Manifest checksum mismatch.');
            }
            $manifest = json_decode($raw, true, flags: JSON_THROW_ON_ERROR);
            $data = Validator::make($manifest, [
                'recovery_price_rows' => 'present|array|max:500',
                'recovery_price_rows.*.id' => 'required|integer|min:1|distinct',
                'recovery_price_rows.*.product_id' => 'required|integer|min:1',
                'recovery_price_rows.*.product_variant_id' => 'present|nullable|integer|min:1',
                'audit_product_ids' => 'sometimes|array|max:500',
                'audit_product_ids.*' => 'required|integer|min:1|distinct',
                'audit_from' => 'required_with:audit_product_ids|date',
                'audit_until' => 'required_with:audit_product_ids|date|after_or_equal:audit_from',
                'recovery_price_rows.*.currency_code' => 'required|string|size:3',
                'recovery_price_rows.*.regular_price' => 'required|numeric|in:0,0.00',
                'recovery_price_rows.*.created_at' => 'required|date',
                'recovery_price_rows.*.updated_at' => 'required|date',
                'metadata_records' => 'present|array|max:500',
                'metadata_records.*.hub_product_id' => 'required|integer|min:1|distinct',
                'metadata_records.*.sku' => 'required|string|max:100',
                'metadata_records.*.name' => 'required|string|max:255',
                'metadata_records.*.catalog_metadata' => 'required|array:family_key,family_name,family_aliases,selling_unit,units_per_sale',
                'metadata_records.*.catalog_metadata.family_key' => 'required|string|max:100',
                'metadata_records.*.catalog_metadata.family_name' => 'required|string|max:150',
                'metadata_records.*.catalog_metadata.family_aliases' => 'required|array|max:30',
                'metadata_records.*.catalog_metadata.family_aliases.*' => 'required|string|max:150',
                'metadata_records.*.catalog_metadata.selling_unit' => 'sometimes|required|string|max:50',
                'metadata_records.*.catalog_metadata.units_per_sale' => 'sometimes|required|integer|min:1|max:1000000',
            ])->validate();

            $counts = DB::transaction(fn () => $this->recover($data, (bool) $this->option('apply')));
            $this->info(json_encode($counts, JSON_THROW_ON_ERROR));
            $this->info($this->option('apply') ? 'Recovery applied.' : 'Preview only: no writes.');
            return self::SUCCESS;
        } catch (\Throwable $error) {
            $this->error('Recovery stopped: ' . $error->getMessage());
            return self::FAILURE;
        }
    }

    // Public product responses may replace stored base prices with calculated
    // currency prices. Inspect the underlying rows and their request audit.
    private function auditNewZeroPrices(array $data): array
    {
        if (empty($data['audit_product_ids'])) {
            return [];
        }
        $from = \Illuminate\Support\Carbon::parse($data['audit_from'])->setTimezone(config('app.timezone'));
        $until = \Illuminate\Support\Carbon::parse($data['audit_until'])->setTimezone(config('app.timezone'));
        $rows = ProductPrice::whereIn('product_id', $data['audit_product_ids'])
            ->where('regular_price', 0)
            ->whereBetween('created_at', [$from, $until])
            ->orderBy('id')->get();

        return $rows->map(function (ProductPrice $price) {
            $creation = DB::table('activity_log')->where('subject_type', ProductPrice::class)
                ->where('subject_id', $price->id)->where('event', 'created')->where('log_name', 'model')
                ->orderBy('id')->first(['id', 'request_id']);
            $productUpdate = $creation?->request_id ? DB::table('activity_log')->where('subject_type', Product::class)
                ->where('subject_id', $price->product_id)->where('event', 'updated')
                ->where('request_id', $creation->request_id)->orderBy('id')->first(['id']) : null;

            return [
                'id' => $price->id, 'product_id' => $price->product_id,
                'product_variant_id' => $price->product_variant_id, 'currency_code' => $price->currency_code,
                'regular_price' => $price->regular_price,
                'created_at' => $price->created_at->toISOString(), 'updated_at' => $price->updated_at->toISOString(),
                'other_price_fields_empty' => $price->sale_price === null && $price->cost_price === null
                    && $price->sale_start_date === null && $price->sale_end_date === null,
                'creation_audit_id' => $creation?->id, 'same_request_product_update_audit_id' => $productUpdate?->id,
            ];
        })->all();
    }

    private function recover(array $data, bool $apply): array
    {
        $prices = [];
        $products = [];

        // Lock parent products first, matching the order of variant price sync.
        $parentIds = array_unique(array_merge(
            array_column($data['recovery_price_rows'], 'product_id'),
            array_column($data['metadata_records'], 'hub_product_id'),
            $data['audit_product_ids'] ?? []
        ));
        $locked = Product::whereIn('id', $parentIds)->orderBy('id')->lockForUpdate()->get()->keyBy('id');
        if ($locked->count() !== count($parentIds)) {
            throw new RuntimeException('A reviewed product is missing.');
        }

        $candidates = $this->auditNewZeroPrices($data);
        $unreviewed = array_diff(array_column($candidates, 'id'), array_column($data['recovery_price_rows'], 'id'));
        if (!$apply && !empty($data['audit_product_ids'])) {
            $this->info(json_encode([
                'audit_zero_prices' => $candidates,
                'additional_zero_price_rows' => array_values($unreviewed),
            ], JSON_THROW_ON_ERROR));
        }
        if ($apply && $unreviewed) {
            throw new RuntimeException('Additional zero price rows require review before applying.');
        }

        foreach ($data['recovery_price_rows'] as $expected) {
            $price = ProductPrice::whereKey($expected['id'])->lockForUpdate()->first();
            if (!$price) {
                // An exact prior recovery is idempotent, but a replacement
                // row or a changed value must not silently count as recovered.
                if (ProductPrice::where('product_id', $expected['product_id'])
                    ->where('product_variant_id', $expected['product_variant_id'])
                    ->where('currency_code', $expected['currency_code'])->exists()) {
                    throw new RuntimeException('A replacement price row exists.');
                }
                continue;
            }
            if ((int) $price->product_id !== (int) $expected['product_id']
                || ($price->product_variant_id === null) !== ($expected['product_variant_id'] === null)
                || (int) $price->product_variant_id !== (int) $expected['product_variant_id']
                || $price->currency_code !== $expected['currency_code']
                || (float) $price->regular_price !== 0.0
                || $price->sale_price !== null || $price->cost_price !== null
                || $price->sale_start_date !== null || $price->sale_end_date !== null
                || !$price->created_at->equalTo(\Illuminate\Support\Carbon::parse($expected['created_at']))
                || !$price->updated_at->equalTo(\Illuminate\Support\Carbon::parse($expected['updated_at']))) {
                throw new RuntimeException('A reviewed zero price row has changed.');
            }

            // A new order or quote in this currency might have relied on the
            // zero row. Surface this for separate review; never alter history.
            foreach (['orders' => 'order_items', 'quotations' => 'quotation_items'] as $parent => $items) {
                $foreignKey = $parent === 'orders' ? 'order_id' : 'quotation_id';
                if (DB::table($items)->join($parent, "$items.$foreignKey", '=', "$parent.id")
                    ->where("$items.product_id", $price->product_id)
                    ->when($price->product_variant_id !== null, fn ($query) => $query->where("$items.product_variant_id", $price->product_variant_id))
                    ->where("$parent.currency_code", $price->currency_code)
                    ->where("$items.created_at", '>=', $price->created_at)
                    ->exists()) {
                    throw new RuntimeException('A subsequent order or quotation requires review.');
                }
            }
            $prices[] = $price;
        }

        foreach ($data['metadata_records'] as $expected) {
            $product = $locked->get($expected['hub_product_id']);
            $name = $product->translations()->where('language_code', 'en')->value('name');
            if ($product->sku !== $expected['sku'] || $name !== $expected['name'] || $product->status !== Product::STATUS_ACTIVE) {
                throw new RuntimeException('A reviewed product identity or status has changed.');
            }
            $metadata = $expected['catalog_metadata'];
            if (($product->catalog_metadata ?? []) == $metadata) {
                continue;
            }
            if (!empty($product->catalog_metadata)) {
                throw new RuntimeException('A reviewed product already has different catalogue metadata.');
            }
            $products[] = [$product, $metadata];
        }

        if ($apply) {
            foreach ($prices as $price) {
                ActivityLogService::log('catalogue_zero_price_recovered', $price, [
                    'manifest_sha256' => $this->option('sha256'),
                    'before' => $price->getAttributes(),
                ], 'Approved recovery of unintended zero price row', required: true);
                $price->delete();
            }
            foreach ($products as [$product, $metadata]) {
                ActivityLogService::log('catalogue_metadata_recovered', $product, [
                    'manifest_sha256' => $this->option('sha256'),
                    'before' => $product->catalog_metadata,
                    'after' => $metadata,
                ], 'Approved catalogue family metadata update', required: true);
                $product->update(['catalog_metadata' => $metadata]);
            }
        }

        return [
            'zero_price_rows_reviewed' => count($data['recovery_price_rows']),
            'zero_price_rows_to_remove' => count($prices),
            'metadata_records_reviewed' => count($data['metadata_records']),
            'metadata_records_to_save' => count($products),
            'additional_zero_price_rows' => count($unreviewed),
        ];
    }
}
