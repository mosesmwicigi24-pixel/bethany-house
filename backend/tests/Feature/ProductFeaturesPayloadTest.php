<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Models\ProductTranslation;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * formatDetail must expose features + aliases: the whole catalog was enriched
 * on 2026-07-30, but the detail formatter omitted both — the admin Features
 * tab loaded an empty list (and saving from that state would have wiped the
 * stored values). Also covers the owner-directed retirement of the standard
 * Chalice Cup Medium (migration 2026_30_07_000004).
 */
class ProductFeaturesPayloadTest extends TestCase
{
    use RefreshDatabase;

    private function makeProduct(string $sku, string $slug, array $overrides = []): Product
    {
        $product = Product::factory()->create(array_merge([
            'sku'          => $sku,
            'slug'         => $slug,
            'status'       => 'active',
            'published_at' => now()->subDay(),
        ], $overrides));
        ProductTranslation::create([
            'product_id' => $product->id, 'language_code' => 'en', 'name' => 'Test ' . $sku,
        ]);
        return $product->fresh();
    }

    public function test_public_detail_exposes_features_and_aliases(): void
    {
        $this->makeProduct('FEAT-01', 'feature-product', [
            'features' => [['icon' => '✨', 'text' => 'Gold-plated brass finish']],
            'aliases'  => ['gilt chalice'],
        ]);

        $res = $this->getJson('/api/v1/products/feature-product')->assertOk();
        $this->assertSame('Gold-plated brass finish', $res->json('product.features.0.text'));
        $this->assertSame(['gilt chalice'], $res->json('product.aliases'));
    }

    public function test_detail_defaults_to_empty_arrays_not_null(): void
    {
        $this->makeProduct('FEAT-02', 'plain-product');

        $res = $this->getJson('/api/v1/products/plain-product')->assertOk();
        $this->assertSame([], $res->json('product.features'));
        $this->assertSame([], $res->json('product.aliases'));
    }

    public function test_catalogue_metadata_round_trips_and_existing_clients_preserve_it(): void
    {
        \Illuminate\Support\Facades\Artisan::call('permission:sync');
        $user = \App\Models\User::factory()->create();
        $user->assignRole(\Spatie\Permission\Models\Role::findByName('super_admin', 'sanctum'));
        \Laravel\Sanctum\Sanctum::actingAs($user->fresh());

        $piece = $this->makeProduct('META-PART', 'fixture-part');
        $product = $this->makeProduct('META-PACK', 'fixture-pack');
        $metadata = [
            'family_key' => 'fixture-family',
            'family_name' => 'Fixture family',
            'family_aliases' => ['fixture alternatives'],
            'selling_unit' => 'pack',
            'units_per_sale' => 12,
            'included_items' => [['product_id' => $piece->id, 'quantity' => 12]],
            'related_products' => [['product_id' => $piece->id, 'relationship' => 'companion']],
        ];
        $path = "/api/v1/admin/products/{$product->id}";
        $this->putJson($path, ['catalog_metadata' => $metadata, 'aliases' => ['fixture bundle']])
            ->assertOk();
        $this->assertEquals($metadata, $product->fresh()->catalog_metadata);
        $this->getJson('/api/v1/products/fixture-pack')->assertOk()
            ->assertJsonPath('product.catalog_metadata.units_per_sale', 12)
            ->assertJsonPath('product.aliases.0', 'fixture bundle');
        $this->putJson($path, ['is_featured' => true])->assertOk();
        $this->assertEquals($metadata, $product->fresh()->catalog_metadata);

        $this->putJson($path, ['catalog_metadata' => [
            'included_items' => [['product_id' => $product->id, 'quantity' => 1]],
        ]])->assertUnprocessable();
        $this->putJson($path, ['catalog_metadata' => ['units_per_sale' => 0]])
            ->assertUnprocessable();
        $this->assertEquals($metadata, $product->fresh()->catalog_metadata);
    }

    public function test_admin_detail_exposes_existing_production_stage_selection(): void
    {
        \Illuminate\Support\Facades\Artisan::call('permission:sync');
        $user = \App\Models\User::factory()->create();
        $user->assignRole(\Spatie\Permission\Models\Role::findByName('super_admin', 'sanctum'));
        \Laravel\Sanctum\Sanctum::actingAs($user->fresh());
        $product = $this->makeProduct('META-STAGES', 'fixture-stages', [
            'production_stage_ids' => [1, 2],
        ]);
        $path = "/api/v1/admin/products/{$product->id}";
        $this->getJson($path)->assertOk()->assertJsonPath('product.production_stage_ids', [1, 2]);
        $this->putJson($path, ['catalog_metadata' => [
            'family_key' => 'fixture-family', 'family_name' => 'Fixture family',
            'family_aliases' => ['fixture alternatives'],
        ]])->assertOk();
        $this->assertSame([1, 2], $product->fresh()->production_stage_ids);
    }

    public function test_standard_chalice_archived_with_redirect_to_survivor(): void
    {
        $survivor = $this->makeProduct('7IM6K8KA4', 'golden-chalice-cup-medium');
        $retire   = $this->makeProduct('7IM6K8KA4-D2C7', 'chalice-cup-medium');

        $m = include database_path('migrations/2026_30_07_000004_archive_standard_chalice_cup.php');
        $m->up();

        $this->assertSame('archived', $retire->fresh()->status);
        $this->assertSame('active', $survivor->fresh()->status);
        $this->assertSame($survivor->id,
            (int) DB::table('product_slug_redirects')->where('old_slug', 'chalice-cup-medium')->value('product_id'));

        // Old URL resolves to the survivor through the show() fallback.
        $res = $this->getJson('/api/v1/products/chalice-cup-medium')->assertOk();
        $this->assertSame('golden-chalice-cup-medium', $res->json('product.slug'));
    }
}
