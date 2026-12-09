<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\Customer;
use App\Models\OrderItem;
use App\Models\Product;
use App\Models\ProductionOrder;
use App\Models\ProductPrice;
use App\Models\ProductVariant;
use App\Models\ProductTranslation;
use App\Support\MeasurementProfiles;
use App\Mail\StorefrontOrderReceiptMail;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * Guest checkout bridge (POST /api/v1/storefront/orders): the storefront's
 * one-shot order endpoint. Covers currency resolution (KE→KES, else USD),
 * made-to-order lines raising linked production orders with the customer's
 * measurements, required-measurement validation against the product
 * template, and client_request_id idempotency.
 */
class StorefrontGuestCheckoutTest extends TestCase
{
    use RefreshDatabase;

    public function test_profiled_quote_binds_sheet_and_measurements_and_snapshots_them(): void
    {
        $gown = $this->makeProduct(['is_producible' => true]);
        $fields = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
        $gown->measurement_profiles = ['men' => $fields, 'ladies' => $fields];
        $gown->save();
        $version = MeasurementProfiles::version($fields);
        $this->getJson("/api/v1/products/{$gown->slug}")->assertOk()
            ->assertJsonPath('product.measurement_profiles.men.0.name', 'Chest')
            ->assertJsonPath('product.measurement_profile_versions.men', $version);
        $list = $this->getJson('/api/v1/products')->assertOk();
        $listed = collect($list->json('data'))->firstWhere('id', $gown->id);
        $this->assertSame($version, $listed['measurement_profile_versions']['men'] ?? null);
        $payload = $this->payload($gown, ['items' => [[
            'slug' => $gown->slug, 'quantity' => 1, 'measurements' => ['Chest' => '40'],
            'measurement_profile' => 'men', 'measurement_profile_version' => $version,
        ]]]);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $token = $preview->json('quote_token');
        $changed = $payload;
        $changed['items'][0]['measurements']['Chest'] = '41';
        $this->postJson('/api/v1/storefront/orders', [...$changed, 'quote_token' => $token])->assertStatus(422);
        $changed = $payload;
        $changed['items'][0]['measurement_profile'] = 'ladies';
        $this->postJson('/api/v1/storefront/orders', [...$changed, 'quote_token' => $token])->assertStatus(422);
        $res = $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $token])->assertCreated();
        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        $item = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertSame(['profile' => 'men', 'version' => $version, 'fields' => $fields], $item->measurement_profile_snapshot);
        $this->assertSame('men', ProductionOrder::findOrFail($item->production_order_id)->measurements['gender']);
    }

    public function test_profile_is_rechecked_inside_transaction_before_customer_or_order_writes(): void
    {
        $gown = $this->makeProduct(['is_producible' => true]);
        $fields = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
        $gown->measurement_profiles = ['men' => $fields, 'ladies' => null];
        $gown->save();
        $changed = false;
        // Interleave a profile edit after initial validation and before the
        // order transaction, recreating the stale-read race deterministically.
        DB::listen(function ($event) use (&$changed, $gown) {
            if (!$changed && in_array('order_prefix', $event->bindings, true)) {
                $changed = true;
                DB::table('products')->where('id', $gown->id)->update([
                    'measurement_profiles' => json_encode(['men' => [], 'ladies' => null]),
                ]);
            }
        });
        $payload = $this->payload($gown, ['items' => [[
            'slug' => $gown->slug, 'quantity' => 1, 'measurements' => ['Chest' => '40'],
            'measurement_profile' => 'men', 'measurement_profile_version' => MeasurementProfiles::version($fields),
        ]]]);
        $this->postJson('/api/v1/storefront/orders', $payload)->assertStatus(409)
            ->assertJsonPath('code', 'MEASUREMENT_SHEET_CHANGED');
        $this->assertTrue($changed, 'The profile change must occur at the intended interleaving.');
        $this->assertSame(0, Order::count());
        $this->assertDatabaseMissing('customers', ['phone' => '+254712345678']);
    }

    public function test_stale_profile_is_explicitly_rejected_before_any_order_write(): void
    {
        $gown = $this->makeProduct(['is_producible' => true]);
        $fields = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
        $gown->measurement_profiles = ['men' => $fields, 'ladies' => null];
        $gown->save();
        $payload = $this->payload($gown, ['items' => [[
            'slug' => $gown->slug, 'quantity' => 1, 'measurements' => ['Chest' => '40'],
            'measurement_profile' => 'men', 'measurement_profile_version' => MeasurementProfiles::version([]),
        ]]]);
        $this->postJson('/api/v1/storefront/orders', $payload)->assertStatus(409)
            ->assertJsonPath('code', 'MEASUREMENT_SHEET_CHANGED');
        $this->assertSame(0, Order::count());
        $this->assertDatabaseMissing('customers', ['phone' => '+254712345678']);
    }

    private function makeProduct(array $attrs = [], array $prices = ['KES' => 1500, 'USD' => 14]): Product
    {
        $product = Product::factory()->create(array_merge([
            'status'       => 'active',
            'published_at' => now()->subDay(),
        ], $attrs));

        ProductTranslation::create([
            'product_id'    => $product->id,
            'language_code' => 'en',
            'name'          => 'Test ' . $product->sku,
        ]);

        foreach ($prices as $code => $amount) {
            ProductPrice::create([
                'product_id'    => $product->id,
                'currency_code' => $code,
                'regular_price' => $amount,
            ]);
        }

        return $product->fresh();
    }

    private function payload(Product $product, array $overrides = []): array
    {
        return array_replace_recursive([
            'customer' => [
                'first_name' => 'Jane',
                'last_name'  => 'Mwangi',
                'phone'      => '+254712345678',
                'church'     => "St. Andrew's Cathedral",
            ],
            'delivery' => [
                'method'  => 'delivery',
                'address' => 'Moi Avenue, Nairobi',
                'city'    => 'Nairobi',
            ],
            'payment_method' => 'mpesa',
            'items'          => [
                ['slug' => $product->slug, 'quantity' => 2],
            ],
        ], $overrides);
    }

    public function test_kenyan_guest_order_is_created_as_online_in_kes(): void
    {
        $product = $this->makeProduct();

        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'country_code' => 'KE',
        ]));

        $res->assertStatus(201)
            ->assertJsonPath('order.currency_code', 'KES');

        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        $this->assertSame('online', $order->order_type);
        $this->assertSame('pending', $order->status);
        $this->assertSame('KE', $order->customer_country_code);
        $this->assertFalse((bool) $order->is_international);
        $this->assertEquals(3000, (float) $order->total_amount); // 2 × KES 1,500
        $this->assertNull($order->user_id);
        $this->assertNotNull($order->customer_id);
        $this->assertSame('+254712345678', Customer::findOrFail($order->customer_id)->phone);
        $this->assertStringContainsString('/pay/', $res->json('payment_link'));
        $this->assertSame(1, OrderItem::where('order_id', $order->id)->count());
    }

    public function test_existing_guest_contact_needs_matching_verified_session_for_customer_link(): void
    {
        $product = $this->makeProduct();
        $customer = Customer::create(['first_name' => 'Jane', 'phone' => '+254712345678']);
        $otp = \Mockery::mock(\App\Services\StorefrontOtpService::class);
        $otp->shouldReceive('sessionContact')->with('wrong-session')->once()
            ->andReturn(['type' => 'phone', 'value' => '254700000001']);
        $otp->shouldReceive('sessionContact')->with('right-session')->once()
            ->andReturn(\App\Services\StorefrontOtpService::normalizeContact($customer->phone));
        $this->instance(\App\Services\StorefrontOtpService::class, $otp);

        $guest = $this->postJson('/api/v1/storefront/orders', $this->payload($product),
            ['X-Storefront-Order-Session' => 'wrong-session'])->assertCreated();
        $this->assertNull(Order::where('order_number', $guest->json('order.order_number'))->firstOrFail()->customer_id);
        $verified = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'customer' => ['phone' => '0712345678'],
        ]),
            ['X-Storefront-Order-Session' => 'right-session'])->assertCreated();
        $order = Order::where('order_number', $verified->json('order.order_number'))->firstOrFail();
        $this->assertEquals($customer->id, $order->customer_id);
        $this->assertNull($order->user_id);
        $this->assertSame(1, Customer::where('phone', $customer->phone)->count());
    }

    public function test_international_order_resolves_to_usd(): void
    {
        $product = $this->makeProduct();

        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'country_code'   => 'US',
            'payment_method' => 'card',
        ]));

        $res->assertStatus(201)->assertJsonPath('order.currency_code', 'USD');

        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        $this->assertTrue((bool) $order->is_international);
        $this->assertEquals(28, (float) $order->total_amount); // 2 × $14
    }

    public function test_producible_line_raises_a_linked_production_order(): void
    {
        $gown = $this->makeProduct([
            'is_producible' => true,
            'measurements'  => [
                ['name' => 'Chest', 'unit' => 'in', 'required' => true],
                ['name' => 'Full Length', 'unit' => 'in', 'required' => true],
                ['name' => 'Waist', 'unit' => 'in', 'required' => false],
            ],
        ], ['KES' => 12500, 'USD' => 96]);

        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($gown, [
            'items' => [[
                'slug'         => $gown->slug,
                'quantity'     => 1,
                'measurements' => ['Chest' => '42', 'Full Length' => '58'],
            ]],
        ]));

        $res->assertStatus(201);

        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        $item  = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertTrue((bool) $item->requires_production);
        $this->assertNotNull($item->production_order_id);

        $po = ProductionOrder::findOrFail($item->production_order_id);
        $this->assertSame($order->id, $po->customer_order_id);
        $this->assertSame($item->id, $po->order_item_id);
        $this->assertSame($gown->id, $po->product_id);
        $this->assertTrue((bool) $po->is_customer_order);
        $this->assertSame('42', $po->measurements['Chest']);
        $this->assertSame('58', $po->measurements['Full Length']);
        $this->assertStringStartsWith('PRD-', $po->order_number);

        // Measurements are also visible to staff on the order itself
        $this->assertStringContainsString('Chest: 42', (string) $order->customer_notes);
    }

    public function test_incomplete_measurements_are_rejected(): void
    {
        $gown = $this->makeProduct([
            'is_producible' => true,
            'measurements'  => [
                ['name' => 'Chest', 'unit' => 'in', 'required' => true],
                ['name' => 'Waist', 'unit' => 'in', 'required' => false],
            ],
        ]);

        // Customer chose made-to-measure (sent measurements) but skipped a
        // required field — refuse, don't guess.
        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($gown, [
            'items' => [['slug' => $gown->slug, 'quantity' => 1, 'measurements' => ['Waist' => '32']]],
        ]));

        $res->assertStatus(422);
        $this->assertStringContainsString('Chest', $res->json('message'));
        $this->assertSame(0, Order::count());
        $this->assertSame(0, ProductionOrder::count());
    }

    public function test_producible_with_size_is_a_ready_made_stocked_line(): void
    {
        $gown = $this->makeProduct([
            'is_producible' => true,
            'measurements'  => [
                ['name' => 'Chest', 'unit' => 'in', 'required' => true],
            ],
        ], ['KES' => 12500]);

        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($gown, [
            'items' => [['slug' => $gown->slug, 'quantity' => 1, 'size' => 'L']],
        ]));

        $res->assertStatus(201);

        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        $item  = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertFalse((bool) $item->requires_production);
        $this->assertNull($item->production_order_id);
        $this->assertStringContainsString('Size L', (string) $item->notes);
        $this->assertSame(0, ProductionOrder::count());
        $this->assertStringContainsString('READY-MADE', (string) $order->customer_notes);
    }

    public function test_same_client_request_id_is_idempotent(): void
    {
        $product = $this->makeProduct();
        $payload = $this->payload($product, ['client_request_id' => 'sf-abc-123']);

        $first  = $this->postJson('/api/v1/storefront/orders', $payload);
        $second = $this->postJson('/api/v1/storefront/orders', $payload);

        $first->assertStatus(201);
        $second->assertStatus(200);
        $this->assertSame(
            $first->json('order.order_number'),
            $second->json('order.order_number'),
        );
        $this->assertSame(1, Order::count());
    }

    public function test_receipt_email_sent_when_email_provided(): void
    {
        Mail::fake();
        $product = $this->makeProduct();

        $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'customer' => ['email' => 'jane@example.com'],
        ]))->assertStatus(201);

        Mail::assertSent(StorefrontOrderReceiptMail::class, fn ($m) => $m->hasTo('jane@example.com'));
    }

    public function test_no_receipt_email_without_address(): void
    {
        Mail::fake();
        $product = $this->makeProduct();

        $this->postJson('/api/v1/storefront/orders', $this->payload($product))->assertStatus(201);

        Mail::assertNothingSent();
    }

    public function test_status_endpoint_returns_live_order_state(): void
    {
        $product = $this->makeProduct();
        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($product));
        $token = $res->json('order.payment_token');
        $this->assertNotEmpty($token);

        $status = $this->getJson("/api/v1/storefront/orders/{$token}");
        $status->assertOk()
            ->assertJsonPath('order_number', $res->json('order.order_number'))
            ->assertJsonPath('payment_status', 'pending')
            ->assertJsonPath('shipment', null);
        $this->assertStringContainsString('/pay/', $status->json('payment_link'));

        // Staff ship it -> tracking link appears
        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        \App\Models\OrderShipment::create([
            'order_id'        => $order->id,
            'shipment_number' => 'SHP-TEST-1',
            'status'          => 'in_transit',
            'carrier'         => 'Bethany Rider',
            'tracking_number' => 'BR-001',
            'tracking_token'  => 'testtoken123',
        ]);

        $status2 = $this->getJson("/api/v1/storefront/orders/{$token}");
        $status2->assertOk()->assertJsonPath('shipment.status', 'in_transit');
        $this->assertStringContainsString('/track/testtoken123', $status2->json('shipment.tracking_url'));

        $this->getJson('/api/v1/storefront/orders/not-a-real-token')->assertNotFound();
    }

    public function test_variant_order_sets_variant_at_the_products_price(): void
    {
        $product = Product::factory()->create(['status' => 'active', 'published_at' => now()->subDay(), 'product_type' => 'variable']);
        ProductTranslation::create(['product_id' => $product->id, 'language_code' => 'en', 'name' => 'Princes Cassock']);
        ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 10000]);
        $variant = ProductVariant::create([
            'product_id' => $product->id, 'sku' => $product->sku . '-BLU', 'variant_name' => 'Blue', 'attributes' => ['Colour' => 'Blue'], 'is_active' => true,
        ]);
        ProductPrice::create(['product_id' => $product->id, 'product_variant_id' => $variant->id, 'currency_code' => 'KES', 'regular_price' => 13000]);

        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'items' => [['slug' => $product->slug, 'variant_id' => $variant->id, 'quantity' => 1]],
        ]));

        $res->assertStatus(201);
        $order = Order::where('order_number', $res->json('order.order_number'))->firstOrFail();
        $item  = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertSame($variant->id, $item->product_variant_id);
        $this->assertSame('Blue', $item->variant_name);
        // A variant takes its product's price (owner, 2026-11-27): the 13,000
        // typed on the variant does not stand.
        $this->assertEquals(10000, (float) $item->unit_price);
        $this->assertStringContainsString('Blue', (string) $item->product_name);
        $this->assertEquals(10000, (float) $order->total_amount);
    }

    public function test_unknown_variant_is_rejected(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000]);
        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'items' => [['slug' => $product->slug, 'variant_id' => 999999, 'quantity' => 1]],
        ]));
        $res->assertStatus(422);
    }

    public function test_quoted_variable_product_requires_an_available_option_before_any_write(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000]);
        $variant = ProductVariant::create([
            'product_id' => $product->id, 'sku' => $product->sku . '-RED',
            'variant_name' => 'Red', 'attributes' => ['Colour' => 'Red'], 'is_active' => true,
        ]);
        $customerCount = DB::table('customers')->count();
        foreach ([[], ['variant_id' => null]] as $selection) {
            $response = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
                'preview' => true,
                'items' => [array_merge(['slug' => $product->slug, 'quantity' => 1], $selection)],
            ]));
            $response->assertStatus(422);
            $this->assertStringContainsString('Choose an available option', $response->json('message'));
            $this->assertSame(0, Order::count());
            $this->assertSame($customerCount, DB::table('customers')->count());
        }

        $validPreview = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'preview' => true,
            'items' => [['slug' => $product->slug, 'variant_id' => $variant->id, 'quantity' => 1]],
        ]))->assertOk();
        $response = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
            'quote_token' => $validPreview->json('quote_token'),
        ]));
        $response->assertStatus(422);
        $this->assertStringContainsString('Choose an available option', $response->json('message'));
        $this->assertSame(0, Order::count());
        $this->assertSame($customerCount, DB::table('customers')->count());

        $variant->update(['is_active' => false]);
        $response = $this->postJson('/api/v1/storefront/orders', $this->payload($product, ['preview' => true]));
        $response->assertStatus(422);
        $this->assertStringContainsString('No options are currently available', $response->json('message'));
        $this->assertSame(0, Order::count());
        $this->assertSame($customerCount, DB::table('customers')->count());
    }

    public function test_legacy_variable_order_without_option_retains_parent_price_during_rollout(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000]);
        ProductVariant::create(['product_id' => $product->id, 'sku' => $product->sku . '-LEGACY',
            'variant_name' => 'Different price', 'attributes' => ['Colour' => 'Red'], 'is_active' => true]);
        \Illuminate\Support\Facades\Log::spy();
        $response = $this->postJson('/api/v1/storefront/orders', $this->payload($product))->assertCreated();
        $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
        $item = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertNull($item->product_variant_id);
        $this->assertEquals(5000, (float) $item->unit_price);
        \Illuminate\Support\Facades\Log::shouldHaveReceived('notice')
            ->with('storefront_legacy_final_attempt', [])->once();
        \Illuminate\Support\Facades\Log::shouldHaveReceived('notice')
            ->with('storefront_legacy_order_created', [])->once();
        \Illuminate\Support\Facades\Log::shouldHaveReceived('notice')
            ->with('storefront_legacy_variable_without_variant_attempt', ['product_id' => $product->id])->once();
    }

    public function test_legacy_selected_variant_attempt_and_idempotent_replay_are_counted_separately_without_pii(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000]);
        $variant = ProductVariant::create(['product_id' => $product->id, 'sku' => $product->sku . '-LOG',
            'variant_name' => '8 inches', 'attributes' => ['Size' => '8'], 'is_active' => true]);
        $payload = $this->payload($product, ['client_request_id' => 'legacy-observation-replay',
            'items' => [['slug' => $product->slug, 'variant_id' => $variant->id, 'quantity' => 1]]]);
        \Illuminate\Support\Facades\Log::spy();
        $first = $this->postJson('/api/v1/storefront/orders', $payload)->assertCreated();
        $this->postJson('/api/v1/storefront/orders', $payload)->assertOk()
            ->assertJsonPath('order.order_number', $first->json('order.order_number'));
        $this->assertSame(1, Order::count());
        \Illuminate\Support\Facades\Log::shouldHaveReceived('notice')
            ->with('storefront_legacy_final_attempt', [])->twice();
        \Illuminate\Support\Facades\Log::shouldHaveReceived('notice')
            ->with('storefront_legacy_order_created', [])->once();
        \Illuminate\Support\Facades\Log::shouldHaveReceived('notice')
            ->with('storefront_legacy_idempotent_replay', [])->once();
        \Illuminate\Support\Facades\Log::shouldNotHaveReceived('notice',
            ['storefront_legacy_variable_without_variant_attempt', ['product_id' => $product->id]]);
    }

    public function test_preview_and_quoted_order_do_not_emit_legacy_events(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        \Illuminate\Support\Facades\Log::spy();
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $preview->json('quote_token')])
            ->assertCreated();
        foreach (['storefront_legacy_final_attempt', 'storefront_legacy_order_created', 'storefront_legacy_idempotent_replay'] as $event) {
            \Illuminate\Support\Facades\Log::shouldNotHaveReceived('notice', [$event, []]);
        }
    }

    public function test_legacy_telemetry_failure_does_not_block_checkout(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        \Illuminate\Support\Facades\Log::spy();
        \Illuminate\Support\Facades\Log::shouldReceive('notice')
            ->with('storefront_legacy_final_attempt', [])->once()->andThrow(new \RuntimeException('test logger failure'));
        $this->postJson('/api/v1/storefront/orders', $this->payload($product))->assertCreated();
        $this->assertSame(1, Order::count());
    }

    public function test_inactive_or_other_products_variant_is_rejected(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000]);
        $other = $this->makeProduct(['product_type' => 'variable'], ['KES' => 8000]);
        $inactive = ProductVariant::create([
            'product_id' => $product->id, 'sku' => $product->sku . '-OLD',
            'variant_name' => 'Old', 'attributes' => [], 'is_active' => false,
        ]);
        $foreign = ProductVariant::create([
            'product_id' => $other->id, 'sku' => $other->sku . '-ACTIVE',
            'variant_name' => 'Other', 'attributes' => [], 'is_active' => true,
        ]);
        foreach ([$inactive->id, $foreign->id] as $variantId) {
            $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
                'items' => [['slug' => $product->slug, 'variant_id' => $variantId, 'quantity' => 1]],
            ]))->assertStatus(422);
        }
        $this->assertSame(0, Order::count());
    }

    public function test_selected_custom_variant_is_charged_in_the_customer_currency(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000, 'USD' => 50]);
        $variant = ProductVariant::create([
            'product_id' => $product->id, 'sku' => $product->sku . '-BLUE',
            'variant_name' => 'Blue', 'attributes' => ['Colour' => 'Blue'], 'is_active' => true,
        ]);
        foreach (['KES' => 7500, 'USD' => 75] as $currency => $amount) {
            // Build the stored result of an approved override without going
            // through the legacy model writer, which protects custom prices.
            DB::table('product_prices')->insert(['product_id' => $product->id, 'product_variant_id' => $variant->id,
                'currency_code' => $currency, 'regular_price' => $amount, 'created_at' => now(), 'updated_at' => now()]);
        }
        DB::table('product_variants')->where('id', $variant->id)->update(['price_override_mode' => 'custom']);
        foreach ([['KE', 'KES', 7500], ['US', 'USD', 75]] as [$country, $currency, $expected]) {
            $response = $this->postJson('/api/v1/storefront/orders', $this->payload($product, [
                'country_code' => $country,
                'items' => [['slug' => $product->slug, 'variant_id' => $variant->id, 'quantity' => 1]],
            ]));
            $response->assertCreated()->assertJsonPath('order.currency_code', $currency);
            $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
            $item = OrderItem::where('order_id', $order->id)->firstOrFail();
            $this->assertSame($variant->id, $item->product_variant_id);
            $this->assertEquals($expected, (float) $item->unit_price);
            $this->assertEquals($expected, (float) $order->total_amount);
        }
    }

    public function test_legacy_simple_and_made_to_order_products_can_still_checkout_without_variant(): void
    {
        foreach (['simple', 'made_to_order'] as $type) {
            $product = $this->makeProduct(['product_type' => $type], ['KES' => 1500]);
            $response = $this->postJson('/api/v1/storefront/orders', $this->payload($product));
            $response->assertCreated();
            $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
            $item = OrderItem::where('order_id', $order->id)->firstOrFail();
            $this->assertNull($item->product_variant_id);
            $this->assertEquals(1500, (float) $item->unit_price);
        }
    }

    public function test_unpublished_products_are_refused(): void
    {
        $draft = $this->makeProduct(['status' => 'draft', 'published_at' => null]);

        $res = $this->postJson('/api/v1/storefront/orders', $this->payload($draft));

        $res->assertStatus(422);
        $this->assertSame(0, Order::count());
    }

    public function test_preview_is_read_only_and_accepted_quote_matches_the_order(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        $beforeCustomers = DB::table('customers')->count();
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true]);

        $preview->assertOk()->assertJsonPath('quote.currency_code', 'KES')
            ->assertJsonPath('quote.lines.0.quantity', 2)
            ->assertJsonPath('quote.lines.0.effective_unit_price', 1500)
            ->assertJsonPath('quote.shipping_amount', 0);
        $this->assertStringContainsString('no-store', $preview->headers->get('Cache-Control'));
        $this->assertStringContainsString('not included', $preview->json('quote.shipping_fee_note'));
        $this->assertStringNotContainsString('Storefront guest order', $preview->json('quote.shipping_fee_note'));
        $this->assertSame(0, Order::count());
        $this->assertSame($beforeCustomers, DB::table('customers')->count());

        $orderResponse = $this->postJson('/api/v1/storefront/orders', [...$payload,
            'client_request_id' => 'quoted-order-1', 'quote_token' => $preview->json('quote_token')]);
        $orderResponse->assertCreated();
        $order = Order::where('order_number', $orderResponse->json('order.order_number'))->firstOrFail();
        $item = OrderItem::where('order_id', $order->id)->firstOrFail();
        $this->assertEquals($preview->json('quote.total_amount'), (float) $order->total_amount);
        $this->assertEquals($preview->json('quote.lines.0.regular_unit_price'), (float) $item->unit_price);
        $this->assertEquals($preview->json('quote.lines.0.total_price'), (float) $item->total_price);

        // The original request ID remains idempotent after successful creation.
        $this->postJson('/api/v1/storefront/orders', [...$payload,
            'client_request_id' => 'quoted-order-1', 'quote_token' => $preview->json('quote_token')])
            ->assertOk()->assertJsonPath('order.order_number', $order->order_number);
        $this->assertSame(1, Order::count());
    }

    public function test_changed_price_or_order_details_require_a_fresh_quote_before_any_write(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $token = $preview->json('quote_token');
        $beforeCustomers = DB::table('customers')->count();

        $changed = $payload;
        $changed['items'][0]['quantity'] = 3;
        $this->postJson('/api/v1/storefront/orders', [...$changed, 'quote_token' => $token])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        DB::table('product_prices')->where('product_id', $product->id)->where('currency_code', 'KES')
            ->whereNull('product_variant_id')->update(['regular_price' => 1700]);
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $token])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');

        $this->assertSame(0, Order::count());
        $this->assertSame($beforeCustomers, DB::table('customers')->count());
        $fresh = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $this->assertEquals(1700, $fresh->json('quote.lines.0.effective_unit_price'));
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $fresh->json('quote_token')])
            ->assertCreated();
    }

    public function test_quote_binds_delivery_address_before_any_order_is_created(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $payload['delivery']['address'] = 'A different address';
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $preview->json('quote_token')])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        $this->assertSame(0, Order::count());
    }

    public function test_expired_or_tampered_quote_is_refused_without_creating_an_order(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $token = $preview->json('quote_token');
        [$expires] = explode('.', $token, 2);
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $expires . '.' . str_repeat('0', 64)])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        $this->travel(301)->seconds();
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $token])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        $this->assertSame(0, Order::count());
    }

    public function test_quote_binds_selected_variant_currency_and_server_discount(): void
    {
        $product = $this->makeProduct(['product_type' => 'variable'], ['KES' => 5000, 'USD' => 50]);
        $variant = ProductVariant::create([
            'product_id' => $product->id, 'sku' => $product->sku . '-QUOTE',
            'variant_name' => 'Quote test', 'attributes' => ['Colour' => 'Blue'], 'is_active' => true,
        ]);
        foreach (['KES' => 7500, 'USD' => 75] as $currency => $amount) {
            DB::table('product_prices')->insert(['product_id' => $product->id, 'product_variant_id' => $variant->id,
                'currency_code' => $currency, 'regular_price' => $amount, 'created_at' => now(), 'updated_at' => now()]);
        }
        DB::table('product_variants')->where('id', $variant->id)->update(['price_override_mode' => 'custom']);
        $promo = \App\Models\Promotion::create(['name' => 'Quote promotion', 'type' => 'product_discount',
            'discount_type' => 'percentage', 'discount_value' => 20, 'is_active' => true,
            'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(), 'conditions' => ['product_ids' => [$product->id]]]);
        $payload = $this->payload($product, ['country_code' => 'US', 'payment_method' => 'card',
            'items' => [['slug' => $product->slug, 'variant_id' => $variant->id, 'quantity' => 1]]]);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $this->assertSame('USD', $preview->json('quote.currency_code'));
        $this->assertEquals(75, $preview->json('quote.lines.0.regular_unit_price'));
        $this->assertEquals(60, $preview->json('quote.lines.0.effective_unit_price'));

        $changedCountry = [...$payload, 'country_code' => 'KE'];
        $this->postJson('/api/v1/storefront/orders', [...$changedCountry, 'quote_token' => $preview->json('quote_token')])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        $promo->update(['is_active' => false]);
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $preview->json('quote_token')])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        $this->assertSame(0, Order::count());
    }

    public function test_quote_cannot_be_used_if_slug_is_reassigned_to_a_different_product(): void
    {
        $original = $this->makeProduct([], ['KES' => 1500]);
        $replacement = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($original, ['country_code' => 'KE']);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $this->assertSame($original->id, $preview->json('quote.lines.0.product_id'));

        // Simulate reassignment without model hooks adding a redirect: the
        // submitted slug still exists and its price is intentionally equal.
        DB::table('products')->where('id', $original->id)->update(['slug' => $original->slug . '-moved']);
        DB::table('products')->where('id', $replacement->id)->update(['slug' => $original->slug]);
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $preview->json('quote_token')])
            ->assertStatus(422)->assertJsonPath('code', 'PRICE_CHANGED');
        $this->assertSame(0, Order::count());
    }

    public function test_quote_preserves_an_authoritative_free_promotion(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        \App\Models\Promotion::create(['name' => 'Free quote promotion', 'type' => 'product_discount',
            'discount_type' => 'percentage', 'discount_value' => 100, 'is_active' => true,
            'starts_at' => now()->subDay(), 'ends_at' => now()->addDay(), 'conditions' => ['product_ids' => [$product->id]]]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        $preview = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        $this->assertEquals(0, $preview->json('quote.lines.0.effective_unit_price'));
        $this->assertEquals(0, $preview->json('quote.total_amount'));
        $response = $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $preview->json('quote_token')])
            ->assertCreated();
        $order = Order::where('order_number', $response->json('order.order_number'))->firstOrFail();
        $this->assertEquals(0, (float) $order->total_amount);
    }

    public function test_checkout_throttle_is_typed_and_has_a_separate_login_bucket(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        $beforeCustomers = DB::table('customers')->count();
        for ($i = 0; $i < 10; $i++) {
            $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])->assertOk();
        }
        $response = $this->postJson('/api/v1/storefront/orders', $payload)
            ->assertStatus(429)->assertJsonPath('code', 'CHECKOUT_THROTTLED')->assertHeader('Retry-After');
        $this->assertGreaterThan(0, $response->json('retry_after_seconds'));
        $this->assertSame(0, Order::count());
        $this->assertSame($beforeCustomers, DB::table('customers')->count());

        // Checkout traffic must not use the login budget. The independent
        // login bucket still stops the sixth login attempt from this IP.
        for ($i = 0; $i < 5; $i++) {
            $this->postJson('/api/v1/admin/auth/login', [])->assertStatus(422);
        }
        $this->postJson('/api/v1/admin/auth/login', [])
            ->assertStatus(429)->assertJsonPath('error', 'rate_limit_exceeded')->assertJsonMissingPath('code');
    }

    public function test_checkout_throttle_keeps_the_five_per_minute_cap_for_legacy_submissions(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        // The overall bucket has room; the independent submission bucket is
        // the reason the sixth direct order is stopped before any write.
        for ($i = 0; $i < 5; $i++) {
            $this->postJson('/api/v1/storefront/orders', $payload)->assertCreated();
        }
        $beforeCustomers = DB::table('customers')->count();
        $this->postJson('/api/v1/storefront/orders', $payload)
            ->assertStatus(429)->assertJsonPath('code', 'CHECKOUT_THROTTLED')->assertHeader('Retry-After');
        $this->assertSame(5, Order::count());
        $this->assertSame($beforeCustomers, DB::table('customers')->count());
    }

    public function test_checkout_throttle_allows_five_reviews_and_submissions_per_minute(): void
    {
        $product = $this->makeProduct([], ['KES' => 1500]);
        $payload = $this->payload($product, ['country_code' => 'KE']);
        $tokens = [];
        for ($i = 0; $i < 5; $i++) {
            $tokens[] = $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])
                ->assertOk()->json('quote_token');
        }
        foreach ($tokens as $token) {
            $this->postJson('/api/v1/storefront/orders', [...$payload, 'quote_token' => $token])->assertCreated();
        }
        $this->assertSame(5, Order::count());
        $this->postJson('/api/v1/storefront/orders', [...$payload, 'preview' => true])
            ->assertStatus(429)->assertJsonPath('code', 'CHECKOUT_THROTTLED');
    }
}
