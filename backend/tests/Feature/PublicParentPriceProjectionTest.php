<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\OrderItem;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductTranslation;
use App\Models\ProductVariant;
use App\Models\Promotion;
use App\Services\CurrencyPricing;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

class PublicParentPriceProjectionTest extends TestCase
{
    use RefreshDatabase;

    public function test_listing_places_projected_parent_price_before_a_variant_in_the_same_currency(): void
    {
        DB::table('currencies')->update(['is_active' => false]);
        foreach ([['KES', 1, true], ['ZMW', .14, false]] as [$code, $rate, $base]) {
            DB::table('currencies')->updateOrInsert(['code' => $code], ['name' => $code, 'symbol' => $code,
                'exchange_rate' => $rate, 'reporting_rate_to_kes' => 1, 'is_base' => $base,
                'is_active' => true, 'priced_from' => null]);
        }
        CurrencyPricing::forget();
        $product = Product::factory()->create(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'variable']);
        ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 100]);
        $variant = ProductVariant::create(['product_id' => $product->id, 'sku' => $product->sku . '-VAR',
            'variant_name' => 'Variant', 'attributes' => [], 'is_active' => true]);
        DB::table('product_prices')->insert(['product_id' => $product->id, 'product_variant_id' => $variant->id,
            'currency_code' => 'ZMW', 'regular_price' => 500, 'created_at' => now(), 'updated_at' => now()]);

        $response = $this->getJson('/api/v1/products?per_page=100')->assertOk();
        $shown = collect($response->json('data'))->firstWhere('id', $product->id);
        $zmwRows = collect($shown['prices'])->where('currency_code', 'ZMW')->values();
        $this->assertCount(2, $zmwRows);
        $this->assertNull($zmwRows[0]['product_variant_id']);
        $this->assertEquals(14, (float) $zmwRows[0]['effective_price']);
        $this->assertSame($variant->id, $zmwRows[1]['product_variant_id']);
        $this->assertEquals(500, (float) $zmwRows[1]['effective_price']);
    }

    public function test_zero_placeholder_is_projected_but_future_and_expired_sales_are_not_applied(): void
    {
        DB::table('currencies')->update(['is_active' => false]);
        foreach ([['KES', 1, true], ['ZMW', .14, false]] as [$code, $rate, $base]) {
            DB::table('currencies')->updateOrInsert(['code' => $code], ['name' => $code, 'symbol' => $code,
                'exchange_rate' => $rate, 'reporting_rate_to_kes' => 1, 'is_base' => $base,
                'is_active' => true, 'priced_from' => null]);
        }
        CurrencyPricing::forget();
        $product = Product::factory()->create(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'simple']);
        $kes = ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 10000]);
        $placeholder = ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'ZMW', 'regular_price' => 0]);
        foreach ([[now()->addDay(), now()->addDays(2)], [now()->subDays(3), now()->subDay()]] as [$start, $end]) {
            DB::table('product_prices')->where('id', $kes->id)->update(['sale_price' => 9500,
                'sale_start_date' => $start->toDateString(), 'sale_end_date' => $end->toDateString()]);
            $response = $this->getJson("/api/v1/products/{$product->slug}")->assertOk();
            $zmw = collect($response->json('product.prices'))->firstWhere('currency_code', 'ZMW');
            $this->assertTrue($zmw['is_computed']);
            $this->assertEquals(1400, (float) $zmw['effective_price']);
            $this->assertNull($zmw['sale_price']);
            $this->assertEquals(0, (float) $placeholder->fresh()->regular_price);
        }
    }

    public function test_public_parent_projections_match_checkout_without_persisting_prices(): void
    {
        DB::table('currencies')->update(['is_active' => false]);
        foreach ([['KES', 1, true, null], ['USD', .01, false, null], ['ZMW', .14, false, null],
            ['ZAR', .20, false, 'USD'], ['EUR', 1, false, null]] as [$code, $rate, $base, $from]) {
            DB::table('currencies')->updateOrInsert(['code' => $code], ['name' => $code, 'symbol' => $code,
                'exchange_rate' => $rate, 'reporting_rate_to_kes' => 1, 'is_base' => $base,
                'is_active' => true, 'priced_from' => $from]);
        }
        DB::table('countries')->updateOrInsert(['code' => 'ZA'], ['name' => 'South Africa',
            'default_currency_code' => 'ZAR', 'is_active' => true]);
        CurrencyPricing::forget();
        $product = Product::factory()->create(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'simple']);
        ProductTranslation::create(['product_id' => $product->id, 'language_code' => 'en', 'name' => 'Projection test']);
        $kes = ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 10000]);
        ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'USD', 'regular_price' => 120]);
        DB::table('product_prices')->where('id', $kes->id)->update(['sale_price' => 9500,
            'sale_start_date' => now()->subDay()->toDateString(), 'sale_end_date' => now()->addDay()->toDateString()]);
        Promotion::create(['name' => 'Projection promotion', 'type' => 'product_discount', 'discount_type' => 'percentage',
            'discount_value' => 5, 'is_active' => true, 'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(),
            'conditions' => ['product_ids' => [$product->id]]]);
        // More than one product verifies that projection does not query price
        // rows once per product and currency in the listing.
        foreach ([1, 2] as $index) {
            $other = Product::factory()->create(['status' => 'active', 'published_at' => now()->subDay()]);
            ProductPrice::create(['product_id' => $other->id, 'currency_code' => 'KES', 'regular_price' => 1000 + $index]);
        }

        DB::flushQueryLog(); DB::enableQueryLog();
        $index = $this->getJson('/api/v1/products?per_page=100&currency=EUR')->assertOk();
        $priceQueries = collect(DB::getQueryLog())->filter(fn ($entry) => str_contains(strtolower($entry['query']), 'product_prices'))->count();
        DB::disableQueryLog();
        $this->assertLessThanOrEqual(2, $priceQueries, 'Listing projection must not query prices per product.');
        $detail = $this->getJson("/api/v1/products/{$product->slug}?currency=EUR")->assertOk();
        foreach ([$index, $detail] as $i => $response) {
            $shown = $i === 0 ? collect($response->json('data'))->firstWhere('id', $product->id) : $response->json('product');
            $zmw = collect($shown['prices'])->firstWhere('currency_code', 'ZMW');
            $zar = collect($shown['prices'])->firstWhere('currency_code', 'ZAR');
            $this->assertNull($zmw['id']);
            $this->assertTrue($zmw['is_computed']);
            $this->assertEquals(1400, (float) $zmw['regular_price']);
            $this->assertEquals(1263.5, (float) $zmw['effective_price']);
            // ZAR follows the stored USD 120, not a synthesized currency.
            $this->assertEquals(2400, (float) $zar['regular_price']);
            $this->assertEquals(2280, (float) $zar['effective_price']);
            $this->assertNull(collect($shown['prices'])->firstWhere('currency_code', 'EUR'));
            $this->assertStringNotContainsString('cost_price', $response->getContent());
        }
        $this->assertFalse(DB::table('product_prices')->where('product_id', $product->id)->whereIn('currency_code', ['ZMW', 'ZAR'])->exists());

        $response = $this->postJson('/api/v1/storefront/orders', [
            'customer' => ['first_name' => 'Jane', 'last_name' => 'Mwangi', 'phone' => '+254712345678'],
            'delivery' => ['method' => 'delivery', 'address' => 'Cape Town'],
            'payment_method' => 'card', 'country_code' => 'ZA',
            'items' => [['slug' => $product->slug, 'quantity' => 1]],
        ])->assertCreated()->assertJsonPath('order.currency_code', 'ZAR');
        $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
        $item = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertEquals(2400, (float) $item->unit_price);
        $this->assertEquals(120, (float) $item->discount_amount);
    }
}
