<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\Outlet;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductVariant;
use App\Models\User;
use App\Services\Approvals\ProposalService;
use App\Services\CurrencyPricing;
use App\Support\ReportingCurrency;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

class VariantOrderLineCurrencyTest extends TestCase
{
    use RefreshDatabase;

    private Product $product;
    private ProductVariant $variant;
    private Order $order;

    protected function setUp(): void
    {
        parent::setUp();
        Notification::fake();
        Artisan::call('permission:sync');
        DB::table('currencies')->update(['is_active' => false]);
        DB::table('currencies')->updateOrInsert(['code' => 'KES'], ['name' => 'KES', 'symbol' => 'KES',
            'exchange_rate' => 1, 'reporting_rate_to_kes' => 1, 'is_base' => true, 'is_active' => true, 'priced_from' => null]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $owner = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $owner->assignRole(Role::findByName('super_admin', 'sanctum'));
        Sanctum::actingAs($owner);
        $this->product = Product::factory()->create();
        ProductPrice::create(['product_id' => $this->product->id, 'currency_code' => 'KES', 'regular_price' => 10000, 'cost_price' => 6000]);
        $this->variant = ProductVariant::create(['product_id' => $this->product->id, 'sku' => 'ORDER-FX-TEST',
            'variant_name' => 'Order FX test', 'attributes' => [], 'is_active' => true]);
        ProductPrice::create(['product_id' => $this->product->id, 'product_variant_id' => $this->variant->id,
            'currency_code' => 'KES', 'regular_price' => 10000, 'cost_price' => 6000]);
        app(ProposalService::class)->propose('variant_price_override', $this->variant->id,
            ['mode' => 'custom', 'kes_price' => 10500], $owner->fresh());
        // EUR is enabled AFTER the custom price, so no direct EUR variant row exists.
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false, 'is_active' => true, 'priced_from' => null]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $outlet = Outlet::factory()->create();
        $this->order = Order::factory()->create(['order_type' => 'pos', 'status' => 'processing', 'payment_status' => 'pending',
            'outlet_id' => $outlet->id, 'currency_code' => 'EUR', 'subtotal' => 0, 'discount_amount' => 0,
            'tax_amount' => 0, 'prices_include_tax' => false, 'shipping_amount' => 0, 'total_amount' => 0]);
    }

    private function edit(array $extra = [])
    {
        return $this->putJson("/api/v1/admin/orders/{$this->order->id}/items", ['items' => [[
            'product_id' => $this->product->id, 'product_variant_id' => $this->variant->id, 'quantity' => 1,
        ] + $extra]]);
    }

    public function test_omitted_price_uses_custom_variant_conversion_in_new_currency(): void
    {
        $this->assertFalse(ProductPrice::where('product_variant_id', $this->variant->id)->where('currency_code', 'EUR')->exists());
        $this->edit()->assertOk();
        $this->assertEquals(94.5, (float) $this->order->fresh()->items()->firstOrFail()->unit_price);
    }

    public function test_explicit_manual_order_price_is_preserved(): void
    {
        $this->edit(['unit_price' => 120])->assertOk();
        $this->assertEquals(120, (float) $this->order->fresh()->items()->firstOrFail()->unit_price);
    }

    public function test_missing_exchange_rate_refuses_without_modifying_the_order(): void
    {
        DB::table('currencies')->where('code', 'EUR')->update(['exchange_rate' => 1]);
        CurrencyPricing::forget();
        $this->edit()->assertStatus(422);
        $this->assertSame(0, $this->order->fresh()->items()->count());
        $this->assertEquals(0, (float) $this->order->fresh()->total_amount);
    }

    public function test_inherited_variant_order_line_prefers_new_parent_currency_price_over_conversion(): void
    {
        $variant = ProductVariant::create(['product_id' => $this->product->id, 'sku' => 'ORDER-FX-INHERIT',
            'variant_name' => 'Inherited', 'attributes' => [], 'is_active' => true]);
        ProductPrice::create(['product_id' => $this->product->id, 'product_variant_id' => $variant->id,
            'currency_code' => 'KES', 'regular_price' => 10000]);
        ProductPrice::create(['product_id' => $this->product->id, 'currency_code' => 'EUR', 'regular_price' => 110]);
        $this->assertFalse(ProductPrice::where('product_variant_id', $variant->id)->where('currency_code', 'EUR')->exists());
        $this->putJson("/api/v1/admin/orders/{$this->order->id}/items", ['items' => [[
            'product_id' => $this->product->id, 'product_variant_id' => $variant->id, 'quantity' => 1,
        ]]])->assertOk();
        $this->assertEquals(110, (float) $this->order->fresh()->items()->firstOrFail()->unit_price);
    }

    public function test_inherited_variant_without_price_rows_still_uses_parent_currency_price(): void
    {
        $variant = ProductVariant::create(['product_id' => $this->product->id, 'sku' => 'ORDER-FX-EMPTY',
            'variant_name' => 'No rows', 'attributes' => [], 'is_active' => true]);
        ProductPrice::create(['product_id' => $this->product->id, 'currency_code' => 'EUR', 'regular_price' => 110]);
        $this->assertSame(0, ProductPrice::where('product_variant_id', $variant->id)->count());
        $this->assertEquals(110, CurrencyPricing::catalogue($this->product->id, $variant->id, 'EUR')['regular_price']);
        $this->putJson("/api/v1/admin/orders/{$this->order->id}/items", ['items' => [[
            'product_id' => $this->product->id, 'product_variant_id' => $variant->id, 'quantity' => 1,
        ]]])->assertOk();
        $this->assertEquals(110, (float) $this->order->fresh()->items()->firstOrFail()->unit_price);
    }

    public function test_inherited_currency_price_drives_order_tax_and_total(): void
    {
        $variant = ProductVariant::create(['product_id' => $this->product->id, 'sku' => 'ORDER-FX-TAX',
            'variant_name' => 'Taxed', 'attributes' => [], 'is_active' => true]);
        ProductPrice::create(['product_id' => $this->product->id, 'currency_code' => 'EUR', 'regular_price' => 110]);
        DB::table('tax_rates')->update(['is_default' => false]);
        DB::table('tax_rates')->insert(['name' => 'VAT', 'rate' => 16, 'tax_type' => 'vat',
            'is_active' => true, 'is_default' => true, 'created_at' => now(), 'updated_at' => now()]);
        \Illuminate\Support\Facades\Cache::flush();
        $this->putJson("/api/v1/admin/orders/{$this->order->id}/items", ['items' => [[
            'product_id' => $this->product->id, 'product_variant_id' => $variant->id, 'quantity' => 1,
        ]]])->assertOk();
        $order = $this->order->fresh();
        $this->assertEquals(110, (float) $order->subtotal);
        $this->assertEquals(18, (float) $order->tax_amount);
        $this->assertEquals(128, (float) $order->total_amount);
    }
}
