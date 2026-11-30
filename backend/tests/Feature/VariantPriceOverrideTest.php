<?php

namespace Tests\Feature;

use App\Models\ApprovalRequest;
use App\Models\ChangeProposal;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductVariant;
use App\Models\ProductTranslation;
use App\Models\Promotion;
use App\Models\Order;
use App\Models\User;
use App\Services\CurrencyPricing;
use App\Support\ReportingCurrency;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

class VariantPriceOverrideTest extends TestCase
{
    use RefreshDatabase;

    private User $owner;
    private User $admin;
    private User $finance;
    private Product $product;
    private ProductVariant $variant;
    private ProductVariant $sibling;

    protected function setUp(): void
    {
        parent::setUp();
        Notification::fake();
        Artisan::call('permission:sync');
        DB::table('currencies')->update(['is_active' => false]);
        foreach ([['KES',1,1,true,null], ['USD',0.01,128,false,null], ['ZMW',0.14,6.5,false,null], ['ZAR',0.20,7,false,'USD']] as [$code,$rate,$reporting,$base,$from]) {
            DB::table('currencies')->updateOrInsert(['code' => $code], ['name' => $code, 'symbol' => $code,
                'exchange_rate' => $rate, 'reporting_rate_to_kes' => $reporting, 'is_base' => $base, 'is_active' => true, 'priced_from' => $from]);
        }
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->owner = $this->person('super_admin');
        $this->admin = $this->person('admin');
        $this->finance = $this->person('finance_manager');
        $this->product = Product::factory()->create();
        $this->row(null, 'KES', 10000, 6000);
        $this->row(null, 'USD', 100);
        $this->variant = $this->variant('T-OVERRIDE-A');
        $this->sibling = $this->variant('T-OVERRIDE-B');
        $this->row($this->variant->id, 'KES', 10000, 6000);
        $this->row($this->variant->id, 'USD', 100);
        $this->row($this->sibling->id, 'KES', 10000, 6400);
        $this->row($this->sibling->id, 'USD', 100);
    }

    private function person(string $role): User
    {
        $user = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $user->assignRole(Role::findByName($role, 'sanctum'));
        return $user->fresh();
    }
    private function variant(string $sku): ProductVariant
    {
        return ProductVariant::create(['product_id' => $this->product->id, 'sku' => $sku, 'variant_name' => $sku, 'attributes' => [], 'is_active' => true]);
    }
    private function row(?int $variantId, string $code, float $regular, ?float $cost = null): ProductPrice
    {
        return ProductPrice::create(['product_id' => $this->product->id, 'product_variant_id' => $variantId,
            'currency_code' => $code, 'regular_price' => $regular, 'cost_price' => $cost]);
    }
    private function price(int $id, string $code): ?ProductPrice
    {
        return ProductPrice::where('product_variant_id', $id)->where('currency_code', $code)->first();
    }
    private function set(User $user, array $override)
    {
        Sanctum::actingAs($user);
        return $this->putJson("/api/v1/admin/products/{$this->product->id}/variants/{$this->variant->id}", ['price_override' => $override]);
    }

    public function test_custom_kes_price_updates_all_customer_currencies_and_survives_parent_changes(): void
    {
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk()
            ->assertJsonPath('variant.price_override_mode', 'custom');
        $this->assertEquals(10500, (float) $this->price($this->variant->id, 'KES')->regular_price);
        $reloaded = collect($this->getJson("/api/v1/admin/products/{$this->product->id}")
            ->assertOk()->json('product.variants'))->keyBy('id');
        $this->assertSame('custom', $reloaded[$this->variant->id]['price_override_mode']);
        $this->assertSame('inherit', $reloaded[$this->sibling->id]['price_override_mode']);
        $this->assertEquals(105, (float) $this->price($this->variant->id, 'USD')->regular_price);
        $this->assertEquals(1470, (float) $this->price($this->variant->id, 'ZMW')->regular_price);
        $this->assertEquals(2100, (float) $this->price($this->variant->id, 'ZAR')->regular_price);
        $this->assertEquals(6000, (float) $this->price($this->variant->id, 'KES')->cost_price);
        $this->assertEquals(105, CurrencyPricing::catalogue($this->product->id, $this->variant->id, 'USD')['effective_price']);
        $master = ProductPrice::where('product_id', $this->product->id)->whereNull('product_variant_id')->where('currency_code', 'KES')->firstOrFail();
        $master->regular_price = 11000; $master->save();
        $this->assertEquals(10500, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
        $this->assertEquals(11000, (float) $this->price($this->sibling->id, 'KES')->fresh()->regular_price);
        Artisan::call('prices:align-variants', ['--apply' => true, '--actor' => $this->owner->id]);
        $this->assertEquals(10500, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
    }

    public function test_pending_custom_price_does_not_change_any_live_currency_until_approved(): void
    {
        $this->set($this->admin, ['mode' => 'custom', 'kes_price' => 13000])->assertOk();
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10000, (float) $this->price($this->variant->id, 'KES')->regular_price);
        $this->assertEquals(100, (float) $this->price($this->variant->id, 'USD')->regular_price);
        $p = ChangeProposal::where('event', 'variant_price_override')->latest('id')->firstOrFail();
        $request = ApprovalRequest::where('event', $p->event)->where('approvable_id', $p->id)->latest('version')->firstOrFail();
        Sanctum::actingAs($this->finance);
        $this->postJson("/api/v1/admin/approvals/{$request->id}/sign", ['approvable_id' => $request->approvable_id, 'version' => $request->version])->assertOk();
        $this->assertSame('custom', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(13000, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
        $this->assertEquals(130, (float) $this->price($this->variant->id, 'USD')->fresh()->regular_price);
    }

    public function test_legacy_form_does_not_erase_custom_prices_and_reset_restores_parent(): void
    {
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk();
        Sanctum::actingAs($this->owner);
        $this->putJson("/api/v1/admin/products/{$this->product->id}/variants/{$this->variant->id}", [
            'variant_name' => 'Renamed', 'prices' => [['currency_code' => 'KES', 'regular_price' => 500, 'cost_price' => 6100]],
        ])->assertOk();
        $this->assertEquals(10500, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
        $this->assertEquals(6100, (float) $this->price($this->variant->id, 'KES')->fresh()->cost_price);
        $this->set($this->owner, ['mode' => 'inherit'])->assertOk();
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10000, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
        $reloaded = collect($this->getJson("/api/v1/admin/products/{$this->product->id}")
            ->assertOk()->json('product.variants'))->keyBy('id');
        $this->assertSame('inherit', $reloaded[$this->variant->id]['price_override_mode']);
        $this->assertEquals(100, (float) $this->price($this->variant->id, 'USD')->fresh()->regular_price);
        $this->assertEquals(6100, (float) $this->price($this->variant->id, 'KES')->fresh()->cost_price);
    }

    public function test_pending_proposal_is_stale_if_parent_or_exchange_rate_changes(): void
    {
        $this->set($this->admin, ['mode' => 'custom', 'kes_price' => 13000])->assertOk();
        $p = ChangeProposal::where('event', 'variant_price_override')->latest('id')->firstOrFail();
        $request = ApprovalRequest::where('event', $p->event)->where('approvable_id', $p->id)->latest('version')->firstOrFail();
        DB::table('currencies')->where('code', 'USD')->update(['exchange_rate' => 0.02]);
        CurrencyPricing::forget();
        Sanctum::actingAs($this->finance);
        $this->postJson("/api/v1/admin/approvals/{$request->id}/sign", ['approvable_id' => $request->approvable_id, 'version' => $request->version])->assertStatus(422)->assertJsonPath('code', 'APPROVAL_STALE');
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10000, (float) $this->price($this->variant->id, 'KES')->regular_price);
        $this->assertEquals(100, (float) $this->price($this->variant->id, 'USD')->regular_price);
    }

    public function test_legacy_product_price_model_cannot_overwrite_an_approved_custom_price(): void
    {
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk();
        $own = $this->price($this->variant->id, 'KES');
        $own->regular_price = 1; $own->cost_price = 6200; $own->save();
        $this->assertEquals(10500, (float) $own->fresh()->regular_price);
        $this->assertEquals(6200, (float) $own->fresh()->cost_price);
    }

    public function test_legacy_missing_parent_currency_cannot_create_an_unapproved_direct_price(): void
    {
        // The product has no ZMW direct row. The legacy payload must not
        // bypass the variant-wide approval by creating a direct ZMW quote.
        Sanctum::actingAs($this->owner);
        $this->putJson("/api/v1/admin/products/{$this->product->id}/variants/{$this->variant->id}", [
            'prices' => [['currency_code' => 'ZMW', 'regular_price' => 0.01]],
        ])->assertOk();
        $this->assertNull($this->price($this->variant->id, 'ZMW'));
        $this->assertEquals(1400, CurrencyPricing::catalogue($this->product->id, $this->variant->id, 'ZMW')['effective_price']);

        $this->postJson("/api/v1/admin/products/{$this->product->id}/variants", [
            'sku' => 'T-OVERRIDE-NEW', 'variant_name' => 'New variant',
            'prices' => [['currency_code' => 'ZMW', 'regular_price' => 0.01]],
        ])->assertStatus(201);
        $created = ProductVariant::where('sku', 'T-OVERRIDE-NEW')->firstOrFail();
        $this->assertEquals(0, (float) $this->price($created->id, 'ZMW')->regular_price);
        $this->assertEquals(1400, CurrencyPricing::catalogue($this->product->id, $created->id, 'ZMW')['effective_price']);
    }

    public function test_missing_rate_and_unacknowledged_sale_refuse_without_partial_change(): void
    {
        DB::table('currencies')->where('code', 'ZMW')->update(['exchange_rate' => 1]); CurrencyPricing::forget();
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertStatus(422);
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10000, (float) $this->price($this->variant->id, 'KES')->regular_price);
        DB::table('currencies')->where('code', 'ZMW')->update(['exchange_rate' => 0.14]); CurrencyPricing::forget();
        $master = ProductPrice::where('product_id', $this->product->id)->whereNull('product_variant_id')->where('currency_code','KES')->firstOrFail();
        Sanctum::actingAs($this->owner); $master->sale_price = 9600; $master->save();
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertStatus(422);
        $this->assertEquals(9600, (float) $this->price($this->variant->id, 'KES')->fresh()->sale_price);
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500, 'clear_sale' => true])->assertOk();
        $this->assertNull($this->price($this->variant->id, 'KES')->fresh()->sale_price);
        $this->assertEquals(9600, (float) $master->fresh()->sale_price);
    }

    public function test_zero_placeholder_requires_confirmation_before_clearing_an_inherited_sale(): void
    {
        $master = ProductPrice::where('product_id', $this->product->id)->whereNull('product_variant_id')
            ->where('currency_code', 'KES')->firstOrFail();
        $own = $this->price($this->variant->id, 'KES');

        // Simulate a legacy placeholder without invoking model sync, which
        // would normally keep the variant aligned with its parent.
        DB::table('product_prices')->where('id', $own->id)->update(['regular_price' => 0, 'sale_price' => null]);
        foreach ([now()->subDay(), now()->addDay()] as $start) {
            DB::table('product_prices')->where('id', $master->id)->update([
                'sale_price' => 9600, 'sale_start_date' => $start->toDateString(),
                'sale_end_date' => now()->addDays(3)->toDateString(),
            ]);
            $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])
                ->assertStatus(422)->assertJsonValidationErrors('price_override');
            $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
            $this->assertEquals(0, (float) $own->fresh()->regular_price);
            $this->assertEquals(9600, (float) $master->fresh()->sale_price);
        }

        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500, 'clear_sale' => true])->assertOk();
        $this->assertSame('custom', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10500, (float) $own->fresh()->regular_price);
        $this->assertNull($own->fresh()->sale_price);
        $this->assertEquals(9600, (float) $master->fresh()->sale_price);
    }

    public function test_custom_variant_does_not_inherit_a_later_product_sale_when_its_own_price_is_set(): void
    {
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk();
        $master = ProductPrice::where('product_id', $this->product->id)->whereNull('product_variant_id')
            ->where('currency_code', 'KES')->firstOrFail();
        DB::table('product_prices')->where('id', $master->id)->update(['sale_price' => 9600]);

        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 11000])->assertOk();
        $this->assertEquals(11000, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
        $this->assertNull($this->price($this->variant->id, 'KES')->fresh()->sale_price);
        $this->assertEquals(9600, (float) $master->fresh()->sale_price);
    }

    public function test_converted_currency_overflow_is_rejected_without_partial_change(): void
    {
        DB::table('currencies')->where('code', 'ZMW')->update(['exchange_rate' => 100000]);
        CurrencyPricing::forget();
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 110000])->assertStatus(422);
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10000, (float) $this->price($this->variant->id, 'KES')->regular_price);
        $this->assertEquals(100, (float) $this->price($this->variant->id, 'USD')->regular_price);
        $this->assertNull($this->price($this->variant->id, 'ZMW'));
    }

    public function test_storefront_product_promotion_still_discounts_the_custom_variant_base_price(): void
    {
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk();
        $this->product->update(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'variable']);
        ProductTranslation::create(['product_id' => $this->product->id, 'language_code' => 'en', 'name' => 'Test variant']);
        Promotion::create(['name' => 'Product promotion', 'type' => 'product_discount', 'discount_type' => 'percentage',
            'discount_value' => 5, 'is_active' => true, 'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(),
            'conditions' => ['product_ids' => [$this->product->id]]]);
        $variants = $this->getJson("/api/v1/products/{$this->product->id}/variants")->assertOk()->json('data');
        $shown = collect(collect($variants)->firstWhere('id', $this->variant->id)['prices'])->firstWhere('currency_code', 'KES');
        $this->assertEquals(10500, (float) $shown['regular_price']);
        $this->assertEquals(9975, (float) $shown['sale_price']);
        $response = $this->postJson('/api/v1/storefront/orders', [
            'customer' => ['first_name' => 'Jane', 'last_name' => 'Mwangi', 'phone' => '+254712345678'],
            'delivery' => ['method' => 'delivery', 'address' => 'Moi Ave', 'city' => 'Nairobi'],
            'payment_method' => 'mpesa', 'country_code' => 'KE',
            'items' => [['slug' => $this->product->slug, 'variant_id' => $this->variant->id, 'quantity' => 1]],
        ])->assertStatus(201);
        $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
        $this->assertEquals(10500, (float) $order->subtotal);
        $this->assertEquals(525, (float) $order->discount_amount);
        $this->assertEquals(9975, (float) $order->total_amount);
        $this->assertEquals(10500, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
    }

    public function test_parent_change_then_variant_change_cannot_split_the_direct_band(): void
    {
        Sanctum::actingAs($this->admin);
        $this->putJson("/api/v1/admin/products/{$this->product->id}", [
            'prices' => [['currency_code' => 'KES', 'regular_price' => 11000], ['currency_code' => 'USD', 'regular_price' => 110]],
        ])->assertOk();
        $this->assertEquals(11000, (float) $this->price($this->variant->id, 'KES')->fresh()->regular_price);
        $this->assertEquals(110, (float) $this->price($this->variant->id, 'USD')->fresh()->regular_price);
        $this->set($this->admin, ['mode' => 'custom', 'kes_price' => 12100])->assertOk();
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $proposal = ChangeProposal::where('event', 'variant_price_override')->latest('id')->firstOrFail();
        $this->assertSame(ChangeProposal::PENDING, $proposal->status);
    }

    public function test_unknown_override_mode_is_rejected_by_postgres(): void
    {
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL check constraint');
        $this->expectException(\Illuminate\Database\QueryException::class);
        DB::table('product_variants')->where('id', $this->variant->id)->update(['price_override_mode' => 'mystery']);
    }

    public function test_duplicate_product_currency_is_refused_without_repricing(): void
    {
        // PostgreSQL's nullable composite unique key can admit two parent
        // rows. Never guess which one an approval intended.
        DB::table('product_prices')->insert(['product_id' => $this->product->id, 'product_variant_id' => null,
            'currency_code' => 'KES', 'regular_price' => 12000, 'created_at' => now(), 'updated_at' => now()]);
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertStatus(422);
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
        $this->assertEquals(10000, (float) $this->price($this->variant->id, 'KES')->regular_price);
    }

    public function test_missing_inherited_currency_uses_parent_price_for_checkout_and_approval_baseline(): void
    {
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false,
            'is_active' => false, 'priced_from' => null]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->row(null, 'EUR', 110);
        $this->assertNull($this->price($this->variant->id, 'EUR'));
        // KES 10,000 would convert to EUR 90, but this parent price is EUR 110.
        $this->assertEquals(110, CurrencyPricing::catalogue($this->product->id, $this->variant->id, 'EUR')['regular_price']);
        $this->set($this->admin, ['mode' => 'custom', 'kes_price' => 10000])->assertOk();
        $proposal = ChangeProposal::where('event', 'variant_price_override')->latest('id')->firstOrFail();
        $this->assertSame(ChangeProposal::PENDING, $proposal->status, 'EUR 110 to EUR 90 exceeds the direct band.');
        $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
    }

    public function test_missing_inherited_currency_with_duplicate_parent_rows_is_unpriceable(): void
    {
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false,
            'is_active' => false, 'priced_from' => null]);
        CurrencyPricing::forget();
        $this->row(null, 'EUR', 110);
        DB::table('product_prices')->insert(['product_id' => $this->product->id, 'product_variant_id' => null,
            'currency_code' => 'EUR', 'regular_price' => 120, 'created_at' => now(), 'updated_at' => now()]);
        $this->assertNull(CurrencyPricing::catalogue($this->product->id, $this->variant->id, 'EUR'));
    }

    public function test_public_inherited_currency_display_matches_promoted_checkout_without_exposing_cost(): void
    {
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false,
            'is_active' => true, 'priced_from' => null]);
        DB::table('countries')->updateOrInsert(['code' => 'FR'], ['name' => 'France', 'default_currency_code' => 'EUR', 'is_active' => true]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->row(null, 'EUR', 110);
        $this->product->update(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'variable']);
        ProductTranslation::create(['product_id' => $this->product->id, 'language_code' => 'en', 'name' => 'Inherited variant']);
        Promotion::create(['name' => 'Product promotion', 'type' => 'product_discount', 'discount_type' => 'percentage',
            'discount_value' => 10, 'is_active' => true, 'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(),
            'conditions' => ['product_ids' => [$this->product->id]]]);
        DB::table('tax_rates')->update(['is_default' => false]);
        DB::table('tax_rates')->insert(['name' => 'VAT', 'rate' => 16, 'tax_type' => 'vat',
            'is_active' => true, 'is_default' => true, 'created_at' => now(), 'updated_at' => now()]);
        \Illuminate\Support\Facades\Cache::flush();

        $responses = [
            $this->getJson("/api/v1/products/{$this->product->id}/variants?currency=EUR")->assertOk(),
            $this->getJson("/api/v1/products/{$this->product->slug}?currency=EUR")->assertOk(),
        ];
        foreach ($responses as $i => $response) {
            $this->assertStringNotContainsString('cost_price', $response->getContent());
            $variant = collect($response->json($i === 0 ? 'data' : 'product.variants'))->firstWhere('id', $this->variant->id);
            $shown = collect($variant['prices'])->firstWhere('currency_code', 'EUR');
            $this->assertNull($shown['id']);
            $this->assertTrue($shown['is_computed']);
            $this->assertSame('inherited', $shown['price_origin']);
            $this->assertEquals(110, (float) $shown['regular_price']);
            $this->assertEquals(99, (float) $shown['effective_price']);
        }
        $this->assertNull($this->price($this->variant->id, 'EUR'), 'Public display must not write an editable price row.');

        $response = $this->postJson('/api/v1/storefront/orders', [
            'customer' => ['first_name' => 'Jane', 'last_name' => 'Mwangi', 'phone' => '+254712345678'],
            'delivery' => ['method' => 'delivery', 'address' => 'Paris', 'city' => 'Paris'],
            'payment_method' => 'card', 'country_code' => 'FR',
            'items' => [['slug' => $this->product->slug, 'variant_id' => $this->variant->id, 'quantity' => 1]],
        ])->assertStatus(201)->assertJsonPath('order.currency_code', 'EUR');
        $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
        $this->assertEquals(110, (float) $order->subtotal);
        $this->assertEquals(11, (float) $order->discount_amount);
        $this->assertEquals(16, (float) $order->tax_amount);
        $this->assertEquals(115, (float) $order->total_amount);
    }

    public function test_public_custom_variant_conversion_does_not_pick_the_parent_price(): void
    {
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk();
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false,
            'is_active' => true, 'priced_from' => null]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->row(null, 'EUR', 110);
        $response = $this->getJson("/api/v1/products/{$this->product->id}/variants?currency=EUR")->assertOk();
        $variant = collect($response->json('data'))->firstWhere('id', $this->variant->id);
        $shown = collect($variant['prices'])->firstWhere('currency_code', 'EUR');
        $this->assertSame('converted', $shown['price_origin']);
        $this->assertEquals(94.5, (float) $shown['effective_price']);
        $this->assertNull($this->price($this->variant->id, 'EUR'));
        $this->assertStringNotContainsString('cost_price', $response->getContent());
    }

    public function test_public_variants_include_new_active_currencies_without_a_currency_parameter(): void
    {
        DB::table('currencies')->whereIn('code', ['USD', 'ZMW'])->update(['is_active' => false]);
        DB::table('product_prices')->where('product_id', $this->product->id)->where('currency_code', 'USD')->delete();
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->set($this->owner, ['mode' => 'custom', 'kes_price' => 10500])->assertOk();
        DB::table('currencies')->where('code', 'USD')->update(['is_active' => true, 'exchange_rate' => .0125]);
        DB::table('currencies')->where('code', 'ZMW')->update(['is_active' => true, 'exchange_rate' => .14]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->product->update(['status' => 'active', 'published_at' => now()->subDay()]);
        $this->assertNull($this->price($this->variant->id, 'USD'));
        $this->assertNull($this->price($this->variant->id, 'ZMW'));
        DB::flushQueryLog(); DB::enableQueryLog();
        $variantsResponse = $this->getJson("/api/v1/products/{$this->product->id}/variants")->assertOk();
        $priceQueries = collect(DB::getQueryLog())->filter(fn ($entry) => str_contains(strtolower($entry['query']), 'product_prices'))->count();
        DB::disableQueryLog();
        $this->assertLessThanOrEqual(3, $priceQueries, 'Public projection must not issue one parent-price query per variant and currency.');
        $detailResponse = $this->getJson("/api/v1/products/{$this->product->slug}")->assertOk();
        foreach ([$variantsResponse, $detailResponse] as $index => $response) {
            $variant = collect($response->json($index === 0 ? 'data' : 'product.variants'))->firstWhere('id', $this->variant->id);
            foreach (['USD' => 131.25, 'ZMW' => 1470] as $code => $expected) {
                $row = collect($variant['prices'])->firstWhere('currency_code', $code);
                $this->assertTrue($row['is_computed']);
                $this->assertNull($row['id']);
                $this->assertEquals($expected, (float) $row['regular_price']);
                $this->assertEquals($expected, CurrencyPricing::catalogue($this->product->id, $this->variant->id, $code)['regular_price']);
            }
            $this->assertStringNotContainsString('cost_price', $response->getContent());
        }
        $this->assertNull($this->price($this->variant->id, 'USD'));
        $this->assertNull($this->price($this->variant->id, 'ZMW'));
    }

    public function test_public_variant_price_rows_remain_json_arrays_after_multiple_placeholder_replacements(): void
    {
        // Multiple zero rows in the middle reproduce the sparse-key pattern
        // seen in production (e.g. 0, 2, 3, 4, 5). Public projections must
        // replace them without ever serializing a JSON object as `prices`.
        DB::table('product_prices')->where('product_variant_id', $this->variant->id)->delete();
        foreach ([['KES', 10000], ['USD', 0], ['ZMW', 1400], ['ZAR', 0], ['GBP', 12]] as [$currency, $amount]) {
            DB::table('product_prices')->insert(['product_id' => $this->product->id, 'product_variant_id' => $this->variant->id,
                'currency_code' => $currency, 'regular_price' => $amount, 'cost_price' => 4,
                'created_at' => now(), 'updated_at' => now()]);
        }
        $empty = $this->variant('T-OVERRIDE-EMPTY');
        DB::table('product_variants')->where('id', $empty->id)->update(['price_override_mode' => 'custom']);
        $this->product->update(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'variable']);
        ProductTranslation::create(['product_id' => $this->product->id, 'language_code' => 'en', 'name' => 'Price list regression']);
        $storedBefore = DB::table('product_prices')->where('product_variant_id', $this->variant->id)
            ->orderBy('id')->get(['id', 'currency_code', 'regular_price', 'cost_price'])->toArray();

        foreach (['', '?currency=USD', '?currency=ZAR', ''] as $query) {
            $response = $this->getJson("/api/v1/products/{$this->product->id}/variants{$query}")->assertOk();
            // Decode as objects to distinguish a JSON object with numeric
            // keys from a genuine JSON array (associative decoding can hide it).
            $body = json_decode($response->getContent(), false, 512, JSON_THROW_ON_ERROR);
            $variants = collect($body->data)->keyBy('id');
            foreach ([$this->variant->id, $this->sibling->id, $empty->id] as $id) {
                $this->assertIsArray($variants[$id]->prices, "Variant {$id} prices must be a JSON array.");
            }
            $rows = collect($variants[$this->variant->id]->prices)->keyBy('currency_code');
            $this->assertCount(5, $rows);
            $this->assertEquals(100, (float) $rows['USD']->regular_price);
            $this->assertEquals(2000, (float) $rows['ZAR']->regular_price);
            $this->assertEquals(1400, (float) $rows['ZMW']->regular_price);
            $this->assertEquals(12, (float) $rows['GBP']->regular_price);
            $this->assertTrue($rows['USD']->is_computed);
            $this->assertTrue($rows['ZAR']->is_computed);
            $this->assertSame([], $variants[$empty->id]->prices);
            $this->assertStringNotContainsString('cost_price', $response->getContent());
        }

        $detail = $this->getJson("/api/v1/products/{$this->product->slug}")->assertOk();
        $public = json_decode($detail->getContent(), false, 512, JSON_THROW_ON_ERROR);
        foreach ($public->product->variants as $variant) $this->assertIsArray($variant->prices);
        $this->assertStringNotContainsString('cost_price', $detail->getContent());

        // Admin and native editors use adminShow/formatDetail, which serializes
        // the real stored rows rather than the public computed projections.
        Sanctum::actingAs($this->owner);
        $admin = $this->getJson("/api/v1/admin/products/{$this->product->id}")->assertOk();
        $adminBody = json_decode($admin->getContent(), false, 512, JSON_THROW_ON_ERROR);
        $adminVariant = collect($adminBody->product->variants)->firstWhere('id', $this->variant->id);
        $this->assertIsArray($adminVariant->prices);
        $this->assertEquals(0, (float) collect($adminVariant->prices)->firstWhere('currency_code', 'USD')->regular_price);
        $this->assertEquals($storedBefore, DB::table('product_prices')->where('product_variant_id', $this->variant->id)
            ->orderBy('id')->get(['id', 'currency_code', 'regular_price', 'cost_price'])->toArray());
    }

    public function test_public_chained_currency_uses_stored_variant_rows_just_like_checkout(): void
    {
        // The parent has USD 120 but this inherited variant only has its KES
        // row. ZAR is priced from USD; the displayed synthetic USD row must
        // never become the anchor, because checkout cannot see that row.
        DB::table('product_prices')->where('product_variant_id', $this->variant->id)->where('currency_code', 'USD')->delete();
        $usd = ProductPrice::where('product_id', $this->product->id)->whereNull('product_variant_id')->where('currency_code', 'USD')->firstOrFail();
        $usd->regular_price = 120; $usd->save();
        DB::table('countries')->updateOrInsert(['code' => 'ZA'], ['name' => 'South Africa', 'default_currency_code' => 'ZAR', 'is_active' => true]);
        $this->product->update(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'variable']);
        ProductTranslation::create(['product_id' => $this->product->id, 'language_code' => 'en', 'name' => 'Inherited variant']);
        Promotion::create(['name' => 'Product promotion', 'type' => 'product_discount', 'discount_type' => 'percentage',
            'discount_value' => 10, 'is_active' => true, 'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(),
            'conditions' => ['product_ids' => [$this->product->id]]]);

        $response = $this->getJson("/api/v1/products/{$this->product->id}/variants?currency=ZAR")->assertOk();
        $variant = collect($response->json('data'))->firstWhere('id', $this->variant->id);
        $usdDisplay = collect($variant['prices'])->firstWhere('currency_code', 'USD');
        $zarDisplay = collect($variant['prices'])->firstWhere('currency_code', 'ZAR');
        $this->assertEquals(120, (float) $usdDisplay['regular_price']);
        $this->assertEquals(2000, (float) $zarDisplay['regular_price']);
        $this->assertEquals(1800, (float) $zarDisplay['effective_price']);
        $this->assertStringNotContainsString('cost_price', $response->getContent());
        $this->assertNull($this->price($this->variant->id, 'USD'));
        $this->assertNull($this->price($this->variant->id, 'ZAR'));

        $response = $this->postJson('/api/v1/storefront/orders', [
            'customer' => ['first_name' => 'Jane', 'last_name' => 'Mwangi', 'phone' => '+254712345678'],
            'delivery' => ['method' => 'delivery', 'address' => 'Cape Town', 'city' => 'Cape Town'],
            'payment_method' => 'card', 'country_code' => 'ZA',
            'items' => [['slug' => $this->product->slug, 'variant_id' => $this->variant->id, 'quantity' => 1]],
        ])->assertStatus(201)->assertJsonPath('order.currency_code', 'ZAR');
        $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
        $this->assertEquals(2000, (float) $order->subtotal);
        $this->assertEquals(200, (float) $order->discount_amount);
        $this->assertEquals(1800, (float) $order->total_amount);
    }

    public function test_cost_blind_approval_presentation_does_not_reveal_cost_percentage(): void
    {
        $this->set($this->admin, ['mode' => 'custom', 'kes_price' => 13000])->assertOk();
        $p = ChangeProposal::where('event', 'variant_price_override')->latest('id')->firstOrFail();
        $request = ApprovalRequest::where('event', $p->event)->where('approvable_id', $p->id)->latest('version')->firstOrFail();
        $blind = $this->person('outlet_manager');
        $presented = app(\App\Services\Approvals\ApprovalEngine::class)->present($request, $blind);
        $this->assertNull($presented['amount']);
        $this->assertNull($presented['amount_kes']);
        $this->assertNull($presented['basis_kes']);
        $this->assertStringNotContainsString('below cost', json_encode($presented['summary'], JSON_THROW_ON_ERROR));
    }
}
