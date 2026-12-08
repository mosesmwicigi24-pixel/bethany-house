<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductTranslation;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * A person who only uploads products (owner, 2026-12-02; ProductEditGate).
 *
 * View + Create + Edit Products, without Publish Products or Edit Any
 * Product: they save drafts, change only what they added, set no cost and
 * move no live price. A role holding both new keys is the old "Edit
 * Products", unchanged.
 */
class ProductUploaderGateTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        DB::table('currencies')->updateOrInsert(
            ['code' => 'KES'],
            ['name' => 'KES', 'symbol' => 'KES', 'exchange_rate' => 1, 'is_base' => true, 'is_active' => true,
             'created_at' => now(), 'updated_at' => now()],
        );
    }

    private function userWith(array $permissions): User
    {
        $user = User::factory()->create();
        foreach ($permissions as $p) {
            $user->givePermissionTo(Permission::findOrCreate($p, 'sanctum'));
        }
        app(PermissionRegistrar::class)->forgetCachedPermissions();

        return $user;
    }

    private function uploader(): User
    {
        return $this->userWith(['products.view', 'products.create', 'products.edit']);
    }

    private function editor(): User
    {
        return $this->userWith(['products.view', 'products.create', 'products.edit', 'products.publish', 'products.edit_any']);
    }

    private function payload(string $status = 'active', array $price = []): array
    {
        return [
            'sku' => 'UP-' . strtoupper(uniqid()), 'product_type' => 'simple', 'status' => $status, 'tax_class' => 'standard',
            'translations' => [['language_code' => 'en', 'name' => 'Made-up stole ' . uniqid(), 'description' => 'A made-up product.']],
            'prices' => [$price + ['currency_code' => 'KES', 'regular_price' => 4000]],
        ];
    }

    private function existing(string $status = 'active', ?User $by = null): Product
    {
        $product = Product::factory()->create(['status' => $status, 'created_by' => $by?->id]);
        ProductTranslation::create(['product_id' => $product->id, 'language_code' => 'en', 'name' => 'Existing', 'description' => 'x']);
        ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 1000, 'cost_price' => 400]);

        return $product;
    }

    // ── the price boxes (owner, 2026-12-08) ──────────────────────────────
    //
    // The product form drew its price rows from Setup's currency list, which
    // needs settings.view. An uploader holds no Setup permission, so the
    // Pricing tab opened with no price boxes in it.

    public function test_an_uploader_gets_the_currencies_to_price_in_without_any_setup_permission(): void
    {
        \Illuminate\Support\Facades\DB::table('currencies')->updateOrInsert(['code' => 'KES'], ['name' => 'Kenyan Shilling', 'symbol' => 'KES', 'exchange_rate' => 1, 'is_base' => true, 'is_active' => true, 'reporting_rate_to_kes' => 1]);
        \Illuminate\Support\Facades\DB::table('currencies')->updateOrInsert(['code' => 'USD'], ['name' => 'US Dollar', 'symbol' => '$', 'exchange_rate' => 0.01, 'is_base' => false, 'is_active' => true, 'reporting_rate_to_kes' => 128]);
        \Illuminate\Support\Facades\DB::table('currencies')->updateOrInsert(['code' => 'XTS'], ['name' => 'Switched off', 'symbol' => 'X', 'exchange_rate' => 2, 'is_base' => false, 'is_active' => false, 'reporting_rate_to_kes' => null]);

        Sanctum::actingAs($this->uploader());
        $res = $this->getJson('/api/v1/admin/products/price-currencies')->assertOk();

        $codes = array_column($res->json('data'), 'code');
        $this->assertSame('KES', $codes[0], 'the base currency leads');
        $this->assertContains('USD', $codes);
        $this->assertNotContains('XTS', $codes, 'only currencies that are switched on');
        foreach ($res->json('data') as $row) {
            $this->assertArrayHasKey('exchange_rate', $row);
            $this->assertArrayNotHasKey('reporting_rate_to_kes', $row, 'the reporting rate is finance\'s');
        }

        // Setup itself stays shut to them.
        $this->getJson('/api/v1/admin/currencies-management')->assertStatus(403);
    }

    public function test_the_price_currencies_are_for_people_who_add_or_edit_products(): void
    {
        Sanctum::actingAs($this->userWith(['products.view']));
        $this->getJson('/api/v1/admin/products/price-currencies')->assertStatus(403);

        Sanctum::actingAs($this->userWith(['production.view', 'production.worker']));
        $this->getJson('/api/v1/admin/products/price-currencies')->assertStatus(403);

        Sanctum::actingAs($this->userWith(['products.view', 'products.edit']));
        $this->getJson('/api/v1/admin/products/price-currencies')->assertOk();
    }

    public function test_an_uploader_prices_their_draft_and_a_later_change_waits_for_approval(): void
    {
        // The first price stands as typed (covered again below). A CHANGE to
        // it is a proposal like anyone's: with no cost on the product the
        // Hub cannot tell whether the new price is below cost, so it waits
        // for the signatures and the saved figure stays. That is the pricing
        // rule, unchanged by this fix; the fix is that the boxes are there.
        $peter = $this->uploader();
        Sanctum::actingAs($peter);
        $id = $this->postJson('/api/v1/admin/products', $this->payload('draft'))->assertStatus(201)->json('product.id');
        $row = ProductPrice::where('product_id', $id)->whereNull('product_variant_id')->where('currency_code', 'KES')->firstOrFail();
        $this->assertEquals(4000.00, (float) $row->regular_price);

        $payload = $this->payload('draft', ['regular_price' => 4200]);
        $payload['sku'] = Product::findOrFail($id)->sku;
        $res = $this->putJson("/api/v1/admin/products/{$id}", $payload)->assertOk();

        $this->assertEquals(4000.00, (float) $row->fresh()->regular_price, 'the saved figure stays until it is signed');
        $this->assertNotEmpty($res->json('proposals'), 'the person is told it is waiting');
        $this->assertTrue(\App\Models\ChangeProposal::where('subject_id', $row->id)->where('maker_id', $peter->id)->exists());
        $this->assertSame('draft', Product::findOrFail($id)->status);
    }

    public function test_what_an_uploader_saves_is_a_draft_with_their_name_on_it_and_no_cost(): void
    {
        $peter = $this->uploader();
        Sanctum::actingAs($peter);

        $res = $this->postJson('/api/v1/admin/products', $this->payload('active', ['cost_price' => 900]))
            ->assertStatus(201)
            ->assertJsonPath('saved_as_draft', true)
            ->assertJsonPath('product.status', 'draft')
            ->assertJsonPath('product.can_edit', true)
            ->assertJsonPath('product.can_publish', false);

        $product = Product::findOrFail($res->json('product.id'));
        $this->assertSame('draft', $product->status);
        $this->assertNull($product->published_at, 'not on the website');
        $this->assertSame($peter->id, (int) $product->created_by);
        $row = ProductPrice::where('product_id', $product->id)->first();
        $this->assertEquals(4000.00, (float) $row->regular_price, 'the price they typed stands on their draft');
        $this->assertNull($row->cost_price, 'a cost is set by someone who may set costs');
    }

    public function test_an_uploader_works_on_their_own_draft_but_cannot_publish_it(): void
    {
        $peter = $this->uploader();
        Sanctum::actingAs($peter);
        $id = $this->postJson('/api/v1/admin/products', $this->payload('draft'))->assertStatus(201)->json('product.id');

        // Their own draft: details and a variant.
        $this->putJson("/api/v1/admin/products/{$id}", ['brand' => 'Bethany', 'status' => 'draft'])->assertOk();
        $this->postJson("/api/v1/admin/products/{$id}/variants", [
            'sku' => 'UP-V-' . uniqid(), 'variant_name' => 'Large', 'attributes' => ['Size' => 'L'],
            'prices' => [['currency_code' => 'KES', 'regular_price' => 4000]],
        ])->assertSuccessful();

        // Putting it on sale is someone else's step, by either door.
        $this->putJson("/api/v1/admin/products/{$id}", ['status' => 'active'])
            ->assertStatus(403)->assertJsonPath('code', 'PRODUCT_PUBLISH_REQUIRED');
        $this->putJson("/api/v1/admin/products/{$id}/publish")->assertStatus(403);
        $this->putJson("/api/v1/admin/products/{$id}/archive")->assertStatus(403);
        $this->assertSame('draft', Product::find($id)->status);
    }

    public function test_once_a_manager_publishes_it_the_uploader_no_longer_changes_it(): void
    {
        $peter = $this->uploader();
        Sanctum::actingAs($peter);
        $id = $this->postJson('/api/v1/admin/products', $this->payload('draft'))->json('product.id');

        Sanctum::actingAs($this->editor());
        $this->putJson("/api/v1/admin/products/{$id}/publish")->assertOk()->assertJsonPath('product.status', 'active');

        Sanctum::actingAs($peter);
        $this->putJson("/api/v1/admin/products/{$id}", ['brand' => 'Changed'])
            ->assertStatus(403)->assertJsonPath('code', 'PRODUCT_PUBLISHED');
        $this->putJson("/api/v1/admin/products/{$id}", [
            'prices' => [['currency_code' => 'KES', 'regular_price' => 3900]],
        ])->assertStatus(403);
        $this->assertEquals(4000.00, (float) ProductPrice::where('product_id', $id)->value('regular_price'), 'a live price did not move');
    }

    public function test_an_uploader_cannot_touch_the_rest_of_the_catalogue(): void
    {
        $live  = $this->existing('active');
        $draft = $this->existing('draft', $this->editor());   // somebody else's draft
        Sanctum::actingAs($this->uploader());

        foreach ([$live, $draft] as $product) {
            $this->putJson("/api/v1/admin/products/{$product->id}", ['brand' => 'Changed'])
                ->assertStatus(403)->assertJsonPath('code', 'PRODUCT_NOT_YOURS');
            $this->postJson("/api/v1/admin/products/{$product->id}/variants", [
                'sku' => 'X-' . uniqid(), 'variant_name' => 'Large', 'attributes' => ['Size' => 'L'],
                'prices' => [['currency_code' => 'KES', 'regular_price' => 1]],
            ])->assertStatus(403);
            $this->deleteJson("/api/v1/admin/products/{$product->id}/video")->assertStatus(403);
        }
        $this->assertEquals(1000.00, (float) ProductPrice::where('product_id', $live->id)->value('regular_price'));

        // The list still shows the catalogue, and says what they may do.
        $rows = collect($this->getJson('/api/v1/admin/products?per_page=50')->assertOk()->json('data'));
        $this->assertFalse($rows->firstWhere('id', $live->id)['can_edit']);

        // Categories and reviews are catalogue-wide.
        $this->putJson('/api/v1/admin/categories/1/toggle')->assertStatus(403);
        $this->postJson('/api/v1/admin/categories', ['name' => 'Made up'])->assertStatus(403);
    }

    public function test_a_live_price_cannot_be_moved_through_the_proposals_door_either(): void
    {
        $live = $this->existing('active');
        $row  = ProductPrice::where('product_id', $live->id)->first();
        $peter = $this->uploader();

        try {
            app(\App\Services\Approvals\ProposalService::class)
                ->propose('selling_price_change', $row->id, ['regular_price' => 990], $peter);
            $this->fail('the proposal should have been refused');
        } catch (\Illuminate\Http\Exceptions\HttpResponseException $e) {
            $this->assertSame(403, $e->getResponse()->getStatusCode());
            $this->assertSame('NOT_THIS_RECORD', $e->getResponse()->getData(true)['code']);
        }
        $this->assertEquals(1000.00, (float) $row->fresh()->regular_price);
    }

    public function test_a_role_with_both_new_keys_is_the_old_edit_products_unchanged(): void
    {
        $live = $this->existing('active');
        Sanctum::actingAs($this->editor());

        $this->postJson('/api/v1/admin/products', $this->payload('active'))
            ->assertStatus(201)->assertJsonPath('saved_as_draft', false)->assertJsonPath('product.status', 'active');
        $this->putJson("/api/v1/admin/products/{$live->id}", ['brand' => 'Changed'])->assertOk();
        $this->putJson("/api/v1/admin/products/{$live->id}/archive")->assertOk();
        $this->assertSame('archived', $live->fresh()->status);
    }

    public function test_the_migration_keeps_every_existing_editor_whole_and_leaves_the_uploader_role_narrow(): void
    {
        $edit = Permission::findOrCreate('products.edit', 'sanctum');
        $manager  = Role::findOrCreate('made_up_catalogue_manager', 'sanctum');
        $uploader = Role::findOrCreate('product_uploader', 'sanctum');
        $other    = Role::findOrCreate('made_up_cashier', 'sanctum');
        $manager->givePermissionTo($edit);
        $uploader->givePermissionTo($edit);
        DB::table('role_has_permissions')->whereIn('permission_id',
            Permission::whereIn('name', ['products.publish', 'products.edit_any'])->pluck('id'))->delete();

        (require database_path('migrations/2026_12_02_100000_products_uploader_gate.php'))->up();
        app(PermissionRegistrar::class)->forgetCachedPermissions();

        foreach (['products.publish', 'products.edit_any'] as $key) {
            $this->assertTrue($manager->fresh()->hasPermissionTo($key, 'sanctum'), "{$key} kept for an existing editor role");
            $this->assertFalse($uploader->fresh()->hasPermissionTo($key, 'sanctum'), "{$key} not given to the uploader role");
            $this->assertFalse($other->fresh()->hasPermissionTo($key, 'sanctum'), "{$key} not given to a role without Edit Products");
        }
    }
}
