<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductTranslation;
use App\Models\ProductVariant;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

class CatalogueMetadataRecoveryTest extends TestCase
{
    use RefreshDatabase;

    private function fixture(): array
    {
        $product = Product::factory()->create([
            'status' => 'active', 'sku' => 'FIXTURE-RECOVERY',
            'production_stage_ids' => [1, 2], 'aliases' => ['fixture alias'],
        ]);
        ProductTranslation::create([
            'product_id' => $product->id, 'language_code' => 'en', 'name' => 'Fixture product',
        ]);
        $variant = ProductVariant::create([
            'product_id' => $product->id, 'sku' => 'FIXTURE-VARIANT',
            'variant_name' => 'Fixture variant', 'attributes' => [], 'is_active' => true,
        ]);
        $priceId = DB::table('product_prices')->insertGetId([
            'product_id' => $product->id, 'product_variant_id' => $variant->id,
            'currency_code' => 'GBP', 'regular_price' => 0,
            'created_at' => now(), 'updated_at' => now(),
        ]);
        $originalId = DB::table('product_prices')->insertGetId([
            'product_id' => $product->id, 'product_variant_id' => $variant->id,
            'currency_code' => 'KES', 'regular_price' => 1500,
            'created_at' => now(), 'updated_at' => now(),
        ]);
        $price = ProductPrice::findOrFail($priceId);
        $metadata = ['family_key' => 'fixture-family', 'family_name' => 'Fixture family', 'family_aliases' => ['fixture options']];
        $manifest = [
            'recovery_price_rows' => [[
                'id' => $price->id, 'product_id' => $product->id, 'product_variant_id' => $variant->id,
                'currency_code' => 'GBP', 'regular_price' => '0.00',
                'created_at' => $price->created_at->toISOString(), 'updated_at' => $price->updated_at->toISOString(),
            ]],
            'metadata_records' => [[
                'hub_product_id' => $product->id, 'sku' => $product->sku,
                'name' => 'Fixture product', 'catalog_metadata' => $metadata,
            ]],
        ];

        return [$product, $priceId, $originalId, $metadata, $manifest];
    }

    private function runManifest(array $manifest, bool $apply): int
    {
        $raw = json_encode($manifest, JSON_THROW_ON_ERROR);
        $path = tempnam(sys_get_temp_dir(), 'catalogue-recovery-');
        file_put_contents($path, $raw);
        try {
            return Artisan::call('catalog:recover-metadata', [
                '--manifest' => $path, '--sha256' => hash('sha256', $raw), '--apply' => $apply,
            ]);
        } finally {
            unlink($path);
        }
    }

    public function test_preview_and_exact_recovery_leave_existing_prices_and_stages_unchanged(): void
    {
        [$product, $zero, $original, $metadata, $manifest] = $this->fixture();
        $this->assertSame(0, $this->runManifest($manifest, false));
        $this->assertDatabaseHas('product_prices', ['id' => $zero]);
        $this->assertNull($product->fresh()->catalog_metadata);

        $this->assertSame(0, $this->runManifest($manifest, true));
        $this->assertDatabaseMissing('product_prices', ['id' => $zero]);
        $this->assertDatabaseHas('product_prices', ['id' => $original, 'regular_price' => 1500]);
        $this->assertEquals($metadata, $product->fresh()->catalog_metadata);
        $this->assertSame([1, 2], $product->fresh()->production_stage_ids);
        $this->assertSame(['fixture alias'], $product->fresh()->aliases);

        $this->assertSame(0, $this->runManifest($manifest, true));
        $this->assertDatabaseMissing('product_prices', ['id' => $zero]);
        $this->assertDatabaseHas('product_prices', ['id' => $original, 'regular_price' => 1500]);
    }

    public function test_a_subsequent_order_in_the_affected_currency_stops_recovery(): void
    {
        [$product, $zero, $original, $metadata, $manifest] = $this->fixture();
        $order = Order::factory()->create(['currency_code' => 'GBP', 'status' => 'pending']);
        DB::table('order_items')->insert([
            'order_id' => $order->id, 'product_id' => $product->id,
            'product_variant_id' => $manifest['recovery_price_rows'][0]['product_variant_id'],
            'sku' => 'FIXTURE-VARIANT', 'product_name' => 'Fixture product',
            'quantity' => 1, 'unit_price' => 0, 'total_price' => 0,
            'created_at' => now()->addSecond(), 'updated_at' => now()->addSecond(),
        ]);
        $this->assertNotSame(0, $this->runManifest($manifest, true));
        $this->assertDatabaseHas('product_prices', ['id' => $zero, 'regular_price' => 0]);
        $this->assertNull($product->fresh()->catalog_metadata);
    }

    public function test_a_changed_reviewed_row_stops_all_writes(): void
    {
        [$product, $zero, $original, $metadata, $manifest] = $this->fixture();
        DB::table('product_prices')->where('id', $zero)->update(['regular_price' => 12]);
        $this->assertNotSame(0, $this->runManifest($manifest, true));
        $this->assertDatabaseHas('product_prices', ['id' => $zero, 'regular_price' => 12]);
        $this->assertDatabaseHas('product_prices', ['id' => $original, 'regular_price' => 1500]);
        $this->assertNull($product->fresh()->catalog_metadata);
    }

    public function test_raw_audit_detects_unreviewed_parent_zero_and_requires_exact_manifest(): void
    {
        [$product, $zero, $original, $metadata, $manifest] = $this->fixture();
        $baseId = DB::table('product_prices')->insertGetId([
            'product_id' => $product->id, 'product_variant_id' => null,
            'currency_code' => 'ZAR', 'regular_price' => 0,
            'created_at' => now(), 'updated_at' => now(),
        ]);
        $base = ProductPrice::findOrFail($baseId);
        $manifest['audit_product_ids'] = [$product->id];
        $manifest['audit_from'] = now()->subMinute()->toISOString();
        $manifest['audit_until'] = now()->addMinute()->toISOString();

        $this->assertSame(0, $this->runManifest($manifest, false));
        $this->assertStringContainsString('"additional_zero_price_rows":[' . $base->id, Artisan::output());
        $this->assertNotSame(0, $this->runManifest($manifest, true));
        $this->assertDatabaseHas('product_prices', ['id' => $base->id]);
        $this->assertNull($product->fresh()->catalog_metadata);

        $manifest['recovery_price_rows'][] = [
            'id' => $base->id, 'product_id' => $product->id, 'product_variant_id' => null,
            'currency_code' => 'ZAR', 'regular_price' => '0.00',
            'created_at' => $base->fresh()->created_at->toISOString(),
            'updated_at' => $base->fresh()->updated_at->toISOString(),
        ];
        $this->assertSame(0, $this->runManifest($manifest, true), Artisan::output());
        $this->assertDatabaseMissing('product_prices', ['id' => $base->id]);
        $this->assertDatabaseHas('product_prices', ['id' => $original, 'regular_price' => 1500]);
        $this->assertEquals($metadata, $product->fresh()->catalog_metadata);
    }

}
