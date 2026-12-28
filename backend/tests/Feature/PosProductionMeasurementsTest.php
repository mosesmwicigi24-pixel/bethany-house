<?php

namespace Tests\Feature;

use App\Models\CashRegister;
use App\Models\Outlet;
use App\Models\Product;
use App\Models\User;
use App\Models\OrderItem;
use App\Support\MeasurementProfiles;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * A Made-to-Order line captured at POS must carry its measurements onto the
 * production order — the workshop reads production_orders.measurements, so if
 * the cashier's measurements never land there they're invisible to production.
 */
class PosProductionMeasurementsTest extends TestCase
{
    use RefreshDatabase;

    private function actor(): User
    {
        $user = User::factory()->create();
        foreach (['pos.access', 'production.view'] as $p) {
            $user->givePermissionTo(Permission::findOrCreate($p, 'sanctum'));
        }
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);
        return $user;
    }

    private function openRegister(Outlet $outlet, User $user): void
    {
        // A cashier who opens a drawer at an outlet works at that outlet.
        // Previously unnecessary because the outlet guard fell open for a
        // user with no assignment at all.
        $user->outlets()->syncWithoutDetaching([$outlet->id]);

        CashRegister::create([
            'register_number' => "REG-{$outlet->id}-{$user->id}",
            'outlet_id'       => $outlet->id,
            'register_name'   => 'Test Register',
            'status'          => 'open',
            'currency_code'   => 'KES',
            'opening_balance' => 5000, 'expected_cash' => 5000,
            'total_sales' => 0, 'total_cash_sales' => 0, 'total_card_sales' => 0,
            'total_mpesa_sales' => 0, 'total_refunds' => 0, 'transaction_count' => 0,
            'opened_by' => $user->id, 'opened_at' => now(),
        ]);
    }

    public function test_pending_pos_and_chat_share_the_existing_order_safeguard(): void
    {
        $user = $this->actor();
        $outlet = Outlet::factory()->create();
        $this->openRegister($outlet, $user);
        $product = Product::factory()->create();
        $existing = \App\Models\Order::factory()->create([
            'customer_phone' => '+254712534687', 'status' => 'pending', 'order_type' => 'online',
        ]);
        OrderItem::create([
            'order_id' => $existing->id, 'product_id' => $product->id,
            'product_name' => 'Test product', 'sku' => $product->sku,
            'quantity' => 2, 'unit_price' => 1500, 'total_price' => 3000,
        ]);
        foreach (['pos', 'whatsapp'] as $channel) {
            $this->postJson('/api/v1/admin/pos/pending-order', [
                'outlet_id' => $outlet->id, 'customer_phone' => '0712534687',
                'channel' => $channel, 'client_request_id' => 'duplicate-' . $channel,
                'items' => [['product_id' => $product->id, 'quantity' => 2, 'unit_price' => 1500]],
            ])->assertStatus(409)->assertJsonPath('code', 'POSSIBLE_DUPLICATE_ORDER')
                ->assertJsonMissingPath('order');
        }
        $this->assertSame(1, \App\Models\Order::withoutViewerScope()->count());
    }

    public function test_pos_mto_measurements_land_on_the_production_order(): void
    {
        $user   = $this->actor();
        $outlet = Outlet::factory()->create();
        $this->openRegister($outlet, $user);
        $product = Product::factory()->create();

        $res = $this->postJson('/api/v1/admin/pos/pending-order', [
            'outlet_id'        => $outlet->id,
            'production_items' => [[
                'product_id'         => $product->id,
                'quantity'           => 2,
                'production_notes'    => 'Purple, ordination',
                'measurement_values' => ['Chest' => '40 in', 'Sleeve' => '24 in'],
            ]],
        ])->assertSuccessful();

        $poNumber = $res->json('production_orders.0');
        $this->assertNotNull($poNumber);

        $po = DB::table('production_orders')->where('order_number', $poNumber)->first();
        $this->assertNotNull($po);
        $this->assertSame(2, (int) $po->quantity);             // line quantity, not 1
        $this->assertSame('Purple, ordination', $po->notes);

        $measurements = json_decode($po->measurements, true);
        $this->assertSame('40 in', $measurements['Chest'] ?? null);
        $this->assertSame('24 in', $measurements['Sleeve'] ?? null);
    }

    public function test_profile_is_snapshotted_and_pending_edit_preserves_workshop_link(): void
    {
        $user = $this->actor();
        $outlet = Outlet::factory()->create();
        $this->openRegister($outlet, $user);
        $product = Product::factory()->create();
        $fields = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
        $product->measurement_profiles = ['men' => $fields, 'ladies' => null];
        $product->save();
        $version = MeasurementProfiles::version($fields);
        $line = ['product_id' => $product->id, 'quantity' => 1, 'production_notes' => 'Purple',
            'measurement_profile' => 'men', 'measurement_profile_version' => $version,
            'measurement_values' => ['Chest' => '40']];
        $created = $this->postJson('/api/v1/admin/pos/pending-order', [
            'outlet_id' => $outlet->id, 'production_items' => [$line],
        ])->assertSuccessful();
        $orderId = $created->json('order_id');
        $stored = OrderItem::where('order_id', $orderId)->firstOrFail();
        $jobId = $stored->production_order_id;
        $this->assertNotNull($jobId);
        $this->assertSame(['profile' => 'men', 'version' => $version, 'fields' => $fields], $stored->measurement_profile_snapshot);
        $this->assertSame(['Chest' => '40', 'gender' => 'men'], json_decode($stored->measurement_values, true));

        // A later template edit must not invalidate an unchanged captured order.
        $product->measurement_profiles = ['men' => [], 'ladies' => null];
        $product->save();
        $line['source_order_item_id'] = $stored->id;
        $this->patchJson("/api/v1/admin/pos/pending-order/{$orderId}", ['production_items' => [$line]])->assertSuccessful();
        $this->assertSame($jobId, $stored->fresh()->production_order_id);
        $this->assertSame('40', json_decode(DB::table('production_orders')->where('id', $jobId)->value('measurements'), true)['Chest']);
        $line['measurement_values']['Chest'] = '42';
        $this->patchJson("/api/v1/admin/pos/pending-order/{$orderId}", ['production_items' => [$line]])->assertStatus(409);
        $this->assertSame('40', json_decode($stored->fresh()->measurement_values, true)['Chest']);
        $this->patchJson("/api/v1/admin/pos/pending-order/{$orderId}", [
            'production_items' => [['product_id' => $product->id, 'quantity' => 1]],
        ])->assertStatus(409);
    }

    public function test_profile_version_and_required_fields_are_enforced(): void
    {
        $user = $this->actor();
        $outlet = Outlet::factory()->create();
        $this->openRegister($outlet, $user);
        $product = Product::factory()->create();
        $fields = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
        $product->measurement_profiles = ['men' => $fields, 'ladies' => null];
        $product->save();
        $line = ['product_id' => $product->id, 'quantity' => 1, 'measurement_profile' => 'men',
            'measurement_profile_version' => MeasurementProfiles::version(null), 'measurement_values' => ['Chest' => '40']];
        $this->postJson('/api/v1/admin/pos/pending-order', ['outlet_id' => $outlet->id, 'production_items' => [$line]])->assertStatus(409);
        $line['measurement_profile_version'] = MeasurementProfiles::version($fields);
        $line['measurement_values'] = [];
        $this->postJson('/api/v1/admin/pos/pending-order', ['outlet_id' => $outlet->id, 'production_items' => [$line]])->assertUnprocessable();
        $this->assertSame(0, OrderItem::count());
    }
}
