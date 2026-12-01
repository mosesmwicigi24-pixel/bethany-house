<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\Payment;
use App\Models\Quotation;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

class RelatedSalesSearchTest extends TestCase
{
    use RefreshDatabase;

    private function viewer(string $roleName, array $permissions, string $scope = 'all'): User
    {
        $role = Role::findOrCreate($roleName, 'sanctum');
        foreach ($permissions as $permission) $role->givePermissionTo(Permission::findOrCreate($permission, 'sanctum'));
        DB::table('roles')->where('id', $role->id)->update(['data_scope' => $scope]);
        $user = User::factory()->create();
        $user->assignRole($role->fresh());
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        return $user;
    }

    public function test_shipments_and_balances_find_their_own_related_documents_and_contacts(): void
    {
        $this->viewer('super_admin', ['shipment.view', 'receivables.view', 'orders.view', 'quotations.view', 'payments.view', 'payments.transactions']);
        $order = Order::factory()->create(['order_number' => 'POS-SEARCH-88', 'payment_status' => 'partial', 'customer_email' => 'buyer@example.test', 'customer_phone' => '0712345678']);
        $order->created_at = '2026-03-01 12:00:00'; $order->save();
        $shipment = DB::table('order_shipments')->insertGetId(['order_id' => $order->id, 'shipment_number' => 'SHP-SEARCH-88', 'tracking_number' => 'TRACK-SEARCH-88', 'shipped_at' => '2026-03-01 12:00:00']);
        Quotation::create(['quote_number' => 'QUO-SEARCH-88', 'converted_order_id' => $order->id]);
        DB::table('sales_documents')->insert(['type' => 'receipt', 'number' => 'RCP-SEARCH-88', 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        Payment::create(['order_id' => $order->id, 'payment_number' => 'PAY-SEARCH-88', 'provider_reference' => 'TXN-SEARCH-88', 'payment_method' => 'mpesa', 'amount' => 100, 'currency_code' => 'KES']);
        foreach (['SHP-SEARCH-88', 'TRACK-SEARCH-88', 'POS-SEARCH-88', 'buyer@example.test', '+254712345678', '345 678', 'RCP-SEARCH-88', 'QUO-SEARCH-88', 'TXN-SEARCH-88'] as $term) {
            $this->getJson('/api/v1/admin/shipments?search=' . urlencode($term))->assertOk()->assertJsonPath('data.0.id', $shipment)->assertJsonCount(1, 'data');
        }
        foreach (['POS-SEARCH-88', 'buyer@example.test', '+254712345678', '345 678', 'RCP-SEARCH-88', 'QUO-SEARCH-88', 'TXN-SEARCH-88'] as $term) {
            $this->getJson('/api/v1/admin/pos/outstanding-balances?search=' . urlencode($term))->assertOk()->assertJsonPath('data.0.id', $order->id)->assertJsonCount(1, 'data');
        }
        $this->getJson('/api/v1/admin/shipments?start_date=2026-03-02')->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/shipments?start_date=2026-03-01&end_date=2026-03-01')->assertOk()->assertJsonCount(1, 'data');
        $this->getJson('/api/v1/admin/shipments?start_date=not-a-date')->assertUnprocessable();
        $this->getJson('/api/v1/admin/shipments?start_date=2026-03-02&end_date=2026-03-01')->assertUnprocessable();
        $this->getJson('/api/v1/admin/pos/outstanding-balances?start_date=2026-03-02')->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/pos/outstanding-balances?start_date=2026-03-01&end_date=2026-03-01')->assertOk()->assertJsonCount(1, 'data');
        $this->getJson('/api/v1/admin/pos/outstanding-balances?start_date=not-a-date')->assertUnprocessable();
    }

    public function test_related_search_respects_order_scope_and_masked_contact_policy(): void
    {
        $viewer = $this->viewer('related_own_masked', ['shipment.view', 'receivables.view', 'orders.view'], 'own');
        $other = User::factory()->create();
        $mine = Order::factory()->create(['created_by' => $viewer->id, 'payment_status' => 'partial', 'customer_email' => 'hidden@example.test', 'customer_phone' => '0712345678', 'customer_first_name' => 'hidden@example.test']);
        $theirs = Order::factory()->create(['created_by' => $other->id, 'payment_status' => 'partial']);
        foreach ([$mine, $theirs] as $order) {
            DB::table('order_shipments')->insert(['order_id' => $order->id, 'shipment_number' => 'SHP-SCOPE-' . $order->id]);
            DB::table('sales_documents')->insert(['type' => 'receipt', 'number' => 'RCP-SCOPE-' . $order->id, 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        }
        foreach (['shipments', 'pos/outstanding-balances'] as $endpoint) {
            $this->getJson('/api/v1/admin/' . $endpoint . '?search=RCP-SCOPE-' . $theirs->id)->assertOk()->assertJsonCount(0, 'data');
            $this->getJson('/api/v1/admin/' . $endpoint . '?search=RCP-SCOPE-' . $mine->id)->assertOk()->assertJsonCount(1, 'data');
            foreach (['hidden@example.test', 'hidden', '0712345678', '345678', '345 678'] as $term) {
                $this->getJson('/api/v1/admin/' . $endpoint . '?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
            }
            $this->getJson('/api/v1/admin/' . $endpoint . '?search=%25%25%25')->assertOk()->assertJsonCount(0, 'data');
        }
        $this->getJson('/api/v1/admin/pos/outstanding-balances?start_date=' . today()->toDateString() . '&end_date=' . today()->toDateString())
            ->assertOk()->assertJsonCount(1, 'data')->assertJsonPath('data.0.id', $mine->id);
    }

    public function test_direct_grant_shipment_only_can_find_noncontact_identifiers_but_not_probe_contacts_or_documents(): void
    {
        $user = User::factory()->create();
        $user->givePermissionTo(Permission::findOrCreate('shipment.view', 'sanctum'));
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        $order = Order::factory()->create(['customer_email' => 'secret@example.test']);
        DB::table('order_shipments')->insert(['order_id' => $order->id, 'shipment_number' => 'SHP-DIRECT-123']);
        DB::table('sales_documents')->insert(['type' => 'receipt', 'number' => 'RCP-DIRECT-123', 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        $this->getJson('/api/v1/admin/shipments?search=SHP-DIRECT-123')->assertOk()->assertJsonCount(1, 'data');
        $this->getJson('/api/v1/admin/shipments?search=' . urlencode('secret@example.test'))->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/shipments?search=RCP-DIRECT-123')->assertOk()->assertJsonCount(0, 'data');
    }

    public function test_mixed_shipment_and_order_contact_policies_use_the_stricter_policy(): void
    {
        $shipmentRole = Role::findOrCreate('production_manager', 'sanctum');
        $shipmentRole->givePermissionTo(Permission::findOrCreate('shipment.view', 'sanctum'));
        $maskedOrderRole = Role::findOrCreate('mixed_masked_order', 'sanctum');
        $maskedOrderRole->givePermissionTo(Permission::findOrCreate('orders.view', 'sanctum'));
        $user = User::factory()->create();
        $user->assignRole($shipmentRole, $maskedOrderRole);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        $order = Order::factory()->create(['order_number' => 'POS-MIXED-23', 'customer_email' => 'secret@example.test', 'customer_first_name' => 'secret@example.test']);
        DB::table('order_shipments')->insert(['order_id' => $order->id, 'shipment_number' => 'SHP-MIXED-23']);
        foreach (['secret@example.test', 'secret'] as $term) {
            $this->getJson('/api/v1/admin/shipments?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
        }
        $this->getJson('/api/v1/admin/shipments?search=POS-MIXED-23')->assertOk()->assertJsonCount(1, 'data');
    }

    public function test_shipment_role_without_order_permission_does_not_widen_existing_order_scope(): void
    {
        $this->viewer('production_manager', ['shipment.view']);
        $order = Order::factory()->create();
        DB::table('order_shipments')->insert(['order_id' => $order->id, 'shipment_number' => 'SHP-NO-ORDER-ACCESS']);
        $this->getJson('/api/v1/admin/shipments?search=SHP-NO-ORDER-ACCESS')->assertOk()->assertJsonCount(0, 'data');
    }

    public function test_related_identifiers_obey_quotation_and_payment_permissions_and_money_window(): void
    {
        $user = $this->viewer('finance_manager', ['shipment.view', 'receivables.view', 'orders.view']);
        $order = Order::factory()->create(['payment_status' => 'partial']);
        DB::table('order_shipments')->insert(['order_id' => $order->id, 'shipment_number' => 'SHP-LIMIT-23']);
        Quotation::create(['quote_number' => 'QUO-LIMIT-23', 'converted_order_id' => $order->id]);
        $old = Payment::create(['order_id' => $order->id, 'payment_number' => 'PAY-LIMIT-OLD', 'provider_reference' => 'TXN-LIMIT-OLD', 'payment_method' => 'mpesa', 'amount' => 100, 'currency_code' => 'KES']);
        $old->created_at = now()->subDays(3); $old->save();
        Payment::create(['order_id' => $order->id, 'payment_number' => 'PAY-LIMIT-NEW', 'provider_reference' => 'TXN-LIMIT-NEW', 'payment_method' => 'mpesa', 'amount' => 100, 'currency_code' => 'KES']);
        foreach (['shipments', 'pos/outstanding-balances'] as $endpoint) {
            foreach (['QUO-LIMIT-23', 'TXN-LIMIT-OLD', 'TXN-LIMIT-NEW'] as $term) {
                $this->getJson('/api/v1/admin/' . $endpoint . '?search=' . $term)->assertOk()->assertJsonCount(0, 'data');
            }
        }
        $user->givePermissionTo(Permission::findOrCreate('payments.view', 'sanctum'));
        $user->givePermissionTo(Permission::findOrCreate('payments.transactions', 'sanctum'));
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        foreach (['shipments', 'pos/outstanding-balances'] as $endpoint) {
            $this->getJson('/api/v1/admin/' . $endpoint . '?search=TXN-LIMIT-OLD')->assertOk()->assertJsonCount(0, 'data');
            $this->getJson('/api/v1/admin/' . $endpoint . '?search=TXN-LIMIT-NEW')->assertOk()->assertJsonCount(1, 'data');
        }
    }
}
