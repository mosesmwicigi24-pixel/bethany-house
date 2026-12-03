<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Models\ProductVariant;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * Variant naming — colour leads, the rest explains.
 *
 * Merchandising names read "{Colour} {Garment} + {trim}": the colour is the
 * headline, attributes sharing a value group into plain language, and a lone
 * trim shows just its value. ProductVariant::composeName is the single source
 * of truth; addVariant applies it when the generator asks (auto_name).
 */
class VariantNamingTest extends TestCase
{
    use RefreshDatabase;

    // ── The naming rule, unit-level ──────────────────────────────────────────

    public function test_colour_leads_and_a_single_trim_shows_just_its_value(): void
    {
        $this->assertSame(
            'White Princes Cassock + Black',
            ProductVariant::composeName('Princes Cassock', ['Colour' => 'White', 'Trim' => 'Black']),
        );
    }

    public function test_attributes_sharing_a_value_group_into_plain_language(): void
    {
        $this->assertSame(
            'White Princes Cassock + Black Piping, Buttons and Pleats',
            ProductVariant::composeName('Princes Cassock', [
                'Colour' => 'White', 'Piping' => 'Black', 'Buttons' => 'Black', 'Pleats' => 'Black',
            ]),
        );
    }

    public function test_different_trim_values_are_labelled_for_disambiguation(): void
    {
        $this->assertSame(
            'White Princes Cassock + Black Piping, Gold Buttons',
            ProductVariant::composeName('Princes Cassock', [
                'Colour' => 'White', 'Piping' => 'Black', 'Buttons' => 'Gold',
            ]),
        );
    }

    public function test_the_products_own_colour_suffix_is_stripped_so_the_variant_colour_leads(): void
    {
        // Product entered as "Princes Cassock – Blue"; the variant is White-bodied.
        $this->assertSame(
            'White Princes Cassock + Red',
            ProductVariant::composeName('Princes Cassock – Blue', ['Colour' => 'White', 'Trim' => 'Red']),
        );
    }

    public function test_a_hyphenated_word_in_the_name_is_not_mistaken_for_a_colour_suffix(): void
    {
        $this->assertSame(
            'Navy T-Shirt',
            ProductVariant::composeName('T-Shirt', ['Colour' => 'Navy']),
        );
    }

    public function test_colour_only_variant_has_no_suffix(): void
    {
        $this->assertSame(
            'White Princes Cassock',
            ProductVariant::composeName('Princes Cassock', ['Colour' => 'White']),
        );
    }

    public function test_first_non_size_attribute_leads_when_no_colour_exists(): void
    {
        // Size is excluded, so the fabric (first remaining attribute) leads.
        $this->assertSame(
            'Cotton Robe',
            ProductVariant::composeName('Robe', ['Size' => 'Large', 'Fabric' => 'Cotton']),
        );
    }

    public function test_the_garment_is_not_repeated_when_the_value_already_names_it(): void
    {
        $this->assertSame(
            'BLACK PREACHING GOWN',
            ProductVariant::composeName('Preaching Gown', ['Colour' => 'BLACK PREACHING GOWN']),
        );
        $this->assertSame(
            'Velvet Doctorate Gown',
            ProductVariant::composeName('Preaching Gown', ['Colour' => 'Velvet Doctorate Gown']),
        );
        $this->assertSame(
            'Purple Chasuble',
            ProductVariant::composeName('Chasuble', ['Colour' => 'Purple']),
        );
    }

    public function test_colour_colours_the_features_and_the_garment_leads(): void
    {
        // The flagship case: colour explains the features, garment (with its
        // own body colour) leads, size is not in the name.
        $this->assertSame(
            'White Princes Cassock + Black Piping, Pleats and Buttons',
            ProductVariant::composeName('White Princes Cassock', [
                'Colour'   => 'Black',
                'Features' => 'Piping, Pleats and Buttons',
                'Size'     => 'M',
            ]),
        );
    }

    public function test_size_is_never_part_of_the_name(): void
    {
        $this->assertSame(
            'Black Cassock',
            ProductVariant::composeName('Cassock', ['Colour' => 'Black', 'Size' => 'XS']),
        );
        // Two sizes of the same colour compose to the same name (they differ by
        // SKU and the size chip, not the name).
        $this->assertSame(
            ProductVariant::composeName('Cassock', ['Colour' => 'Black', 'Size' => 'S']),
            ProductVariant::composeName('Cassock', ['Colour' => 'Black', 'Size' => 'XXL']),
        );
    }

    public function test_features_without_a_colour_still_read_cleanly(): void
    {
        $this->assertSame(
            'Cassock + Piping, Pleats and Buttons',
            ProductVariant::composeName('Cassock', ['Features' => 'Piping, Pleats and Buttons']),
        );
    }

    // ── Through the endpoint ─────────────────────────────────────────────────

    public function test_generator_auto_names_the_variant_server_side(): void
    {
        DB::table('currencies')->updateOrInsert(
            ['code' => 'KES'],
            [ 'name' => 'Kenyan Shilling', 'symbol' => 'KSh',
            'created_at' => now(), 'updated_at' => now(),
        ]);
        $user = User::factory()->create();
        $user->givePermissionTo(Permission::findOrCreate('products.view', 'sanctum'));
        $user->givePermissionTo(Permission::findOrCreate('products.edit', 'sanctum'));
        // A full editor: publishes, and reaches every product (ProductEditGate).
        $user->givePermissionTo(Permission::findOrCreate('products.publish', 'sanctum'));
        $user->givePermissionTo(Permission::findOrCreate('products.edit_any', 'sanctum'));
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);

        $product = Product::factory()->create();
        DB::table('product_translations')->insert([
            'product_id' => $product->id, 'language_code' => 'en',
            'name' => 'Princes Cassock – Blue',
            'created_at' => now(), 'updated_at' => now(),
        ]);

        // No variant_name sent — auto_name asks the server to compose it.
        $res = $this->postJson("/api/v1/admin/products/{$product->id}/variants", [
            'sku'        => 'CLE-PCB-001-WHI-BLA',
            'auto_name'  => true,
            'attributes' => ['Colour' => 'White', 'Piping' => 'Black', 'Buttons' => 'Black', 'Pleats' => 'Black'],
            'prices'     => [['currency_code' => 'KES', 'regular_price' => 13000]],
        ])->assertStatus(201);

        $res->assertJsonPath('variant.variant_name', 'White Princes Cassock + Black Piping, Buttons and Pleats');
    }
}
