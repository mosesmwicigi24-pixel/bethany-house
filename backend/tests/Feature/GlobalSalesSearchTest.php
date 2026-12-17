<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\Payment;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

class GlobalSalesSearchTest extends TestCase
{
    use RefreshDatabase;

    private function actor(string $name, array $permissions = ['orders.view'], string $scope = 'all'): User
    {
        $role = Role::findOrCreate($name, 'sanctum');
        foreach ($permissions as $p) $role->givePermissionTo(Permission::findOrCreate($p, 'sanctum'));
        DB::table('roles')->where('id', $role->id)->update(['data_scope' => $scope]);
        $user = User::factory()->create(['status' => 'active']);
        $user->assignRole($role);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        return $user;
    }

    private function findOrders(string $term): array
    {
        return $this->getJson('/api/v1/admin/search?' . http_build_query(['q' => $term, 'types' => ['orders']]))
            ->assertOk()->json('results');
    }

    private function receipt(Order $order, string $number): void
    {
        DB::table('sales_documents')->insert([
            'number' => $number, 'type' => 'receipt', 'documentable_type' => Order::class,
            'documentable_id' => $order->id, 'created_at' => now(), 'updated_at' => now(),
        ]);
    }

    public function test_full_contact_viewer_finds_orders_by_receipt_email_and_normalized_phone(): void
    {
        $this->actor('finance_manager');
        $order = Order::factory()->create(['customer_email' => 'sample-global@example.test', 'customer_phone' => '+254 712 345 678']);
        $this->receipt($order, 'RCP-GLOBAL-817');
        DB::table('orders')->where('id', $order->id)->update(['customer_phone' => '0712345678']);
        $this->getJson("/api/v1/admin/orders/{$order->id}")->assertOk()
            ->assertJsonPath('order.customer_phone', '+254712345678');
        $this->assertDatabaseHas('orders', ['id' => $order->id, 'customer_phone' => '0712345678']);
        foreach (['RCP-GLOBAL-817', 'sample-global@example.test', '0712345678', '345678', '345 678'] as $term) {
            $this->assertSame([$order->id], collect($this->findOrders($term))->pluck('id')->all(), $term);
        }
        $this->assertSame([], $this->findOrders('%%%'));
    }

    public function test_masked_contacts_cannot_be_probed_through_email_phone_or_names(): void
    {
        $this->actor('masked_palette');
        $order = Order::factory()->create([
            'order_number' => 'ORD-GLOBAL-SAFE', 'customer_first_name' => 'hidden-global@example.test',
            'customer_last_name' => '0712345678', 'customer_email' => 'hidden-global@example.test', 'customer_phone' => '0712345678',
        ]);
        foreach (['hidden-global@example.test', '0712345678', 'hidden-global', '2345'] as $term) {
            $this->assertSame([], $this->findOrders($term), $term);
        }
        $this->assertSame([$order->id], collect($this->findOrders('ORD-GLOBAL-SAFE'))->pluck('id')->all());
    }

    public function test_receipt_search_respects_the_existing_order_scope_and_permission(): void
    {
        $owner = $this->actor('palette_own', ['orders.view'], 'own');
        $mine = Order::factory()->create(['created_by' => $owner->id]);
        $other = Order::factory()->create(['created_by' => User::factory()->create()->id]);
        $this->receipt($mine, 'RCP-SCOPED-MINE');
        $this->receipt($other, 'RCP-SCOPED-OTHER');
        $this->assertSame([$mine->id], collect($this->findOrders('RCP-SCOPED'))->pluck('id')->all());

        $this->actor('palette_without_orders', ['products.view']);
        $this->assertSame([], $this->findOrders('RCP-SCOPED'));
    }

    public function test_order_detail_returns_only_scoped_receipt_identifiers_when_requested(): void
    {
        $actor = $this->actor('receipt_identifiers_own', ['orders.view'], 'own');
        $mine = Order::factory()->create(['created_by' => $actor->id]);
        $other = Order::factory()->create(['created_by' => User::factory()->create()->id]);
        $payment = Payment::factory()->create(['order_id' => $mine->id]);
        $this->receipt($mine, 'RCP-MINE-123');
        $this->receipt($other, 'RCP-OTHER-123');
        DB::table('sales_documents')->where('number', 'RCP-MINE-123')->update([
            'payment_id' => $payment->id,
            'status' => 'void',
            'snapshot' => json_encode(['private' => 'snapshot']),
        ]);

        $this->getJson("/api/v1/admin/orders/{$mine->id}")
            ->assertOk()->assertJsonMissingPath('order.receipt_documents');
        $response = $this->getJson("/api/v1/admin/orders/{$mine->id}?include_receipt_documents=1")
            ->assertOk()->assertJsonMissingPath('order.receipt_documents.0.snapshot');
        $this->assertSame([
            ['number' => 'RCP-MINE-123', 'payment_id' => $payment->id, 'status' => 'void'],
        ], $response->json('order.receipt_documents'));
        $this->getJson("/api/v1/admin/orders/{$other->id}?include_receipt_documents=1")
            ->assertNotFound();
    }

}
