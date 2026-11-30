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

class PublicFreePromotionTest extends TestCase
{
    use RefreshDatabase;

    private function product(string $type, float $price): Product
    {
        $product = Product::factory()->create(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => $type]);
        ProductTranslation::create(['product_id' => $product->id, 'language_code' => 'en', 'name' => 'Free promotion test']);
        ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => $price]);
        return $product;
    }

    public function test_free_promotion_matches_public_parent_and_variant_effective_prices_and_checkout(): void
    {
        $simple = $this->product('simple', 10000);
        $variable = $this->product('variable', 20000);
        $variant = ProductVariant::create(['product_id' => $variable->id, 'sku' => $variable->sku . '-BLUE',
            'variant_name' => 'Blue', 'attributes' => ['Colour' => 'Blue'], 'is_active' => true]);
        ProductPrice::create(['product_id' => $variable->id, 'product_variant_id' => $variant->id,
            'currency_code' => 'KES', 'regular_price' => 20000]);
        Promotion::create(['name' => 'Free promotion', 'type' => 'product_discount', 'discount_type' => 'percentage',
            'discount_value' => 100, 'is_active' => true, 'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(),
            'conditions' => ['product_ids' => [$simple->id, $variable->id]]]);

        $list = $this->getJson('/api/v1/products?per_page=100')->assertOk();
        $simpleList = collect($list->json('data'))->firstWhere('id', $simple->id);
        $simpleRow = collect($simpleList['prices'])->firstWhere('currency_code', 'KES');
        $this->assertEquals(10000, (float) $simpleRow['regular_price']);
        $this->assertEquals(0, (float) $simpleRow['effective_price']);

        $detail = $this->getJson("/api/v1/products/{$simple->slug}")->assertOk();
        $detailRow = collect($detail->json('product.prices'))->firstWhere('currency_code', 'KES');
        $this->assertEquals(0, (float) $detailRow['effective_price']);

        $variants = $this->getJson("/api/v1/products/{$variable->id}/variants")->assertOk();
        $variantData = collect($variants->json('data'))->firstWhere('id', $variant->id);
        $variantRow = collect($variantData['prices'])->firstWhere('currency_code', 'KES');
        $this->assertEquals(20000, (float) $variantRow['regular_price']);
        $this->assertEquals(0, (float) $variantRow['effective_price']);
        $this->assertStringNotContainsString('cost_price', $variants->getContent());

        foreach ([[$simple, null, 10000], [$variable, $variant->id, 20000]] as [$product, $variantId, $regular]) {
            $line = ['slug' => $product->slug, 'quantity' => 1];
            if ($variantId !== null) $line['variant_id'] = $variantId;
            $response = $this->postJson('/api/v1/storefront/orders', [
                'customer' => ['first_name' => 'Jane', 'last_name' => 'Mwangi', 'phone' => '+254712345678'],
                'delivery' => ['method' => 'pickup'], 'payment_method' => 'cash_on_delivery',
                'country_code' => 'KE', 'items' => [$line],
            ])->assertCreated();
            $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
            $item = OrderItem::where('order_id', $order->id)->firstOrFail();
            $this->assertEquals($regular, (float) $item->unit_price);
            $this->assertEquals($regular, (float) $item->discount_amount);
            $this->assertEquals(0, (float) $order->total_amount);
        }

        // Promotion overlays are never stored in catalogue prices.
        $stored = DB::table('product_prices')->where('product_id', $simple->id)->whereNull('product_variant_id')->first();
        $this->assertNull($stored->sale_price);
    }

    public function test_zero_stored_manual_sale_stays_absent_and_zero_regular_price_is_unpriceable(): void
    {
        $simple = $this->product('simple', 1000);
        DB::table('product_prices')->where('product_id', $simple->id)->whereNull('product_variant_id')->update(['sale_price' => 0]);
        $unpriced = $this->product('simple', 0);
        $list = $this->getJson('/api/v1/products?per_page=100')->assertOk();
        $row = collect(collect($list->json('data'))->firstWhere('id', $simple->id)['prices'])->firstWhere('currency_code', 'KES');
        $this->assertEquals(1000, (float) $row['effective_price']);
        $this->assertEquals(1000, CurrencyPricing::catalogue($simple->id, null, 'KES')['effective_price']);
        $this->assertNull(CurrencyPricing::catalogue($unpriced->id, null, 'KES'));
    }
}
