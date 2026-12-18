<?php

namespace Tests\Feature;

use App\Models\Customer;
use App\Models\Order;
use App\Models\SalesDocument;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class ReceiptLookupTest extends TestCase
{
    use RefreshDatabase;

    private User $staff;
    private Customer $customer;
    private Order $order;
    private $payment;

    protected function setUp(): void
    {
        parent::setUp();
        Artisan::call('permission:sync');
        $this->staff = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        foreach (['orders.receipt_lookup', 'orders.view', 'customers.insights', 'payments.view'] as $p) {
            $this->staff->givePermissionTo($p);
        }
        Sanctum::actingAs($this->staff);
        $this->customer = Customer::create(['first_name' => 'Test', 'last_name' => 'Person', 'phone' => '0712000111']);
        $this->order = Order::create(['order_number' => 'TEST-OLD', 'status' => 'confirmed', 'payment_status' => 'paid', 'currency_code' => 'KES', 'subtotal' => 100, 'total_amount' => 100, 'customer_id' => $this->customer->id]);
        $this->payment = $this->order->payments()->create(['payment_number' => 'PAY-EXACT', 'payment_method' => 'cash', 'currency_code' => 'KES', 'amount' => 100, 'status' => 'paid', 'provider_transaction_id' => 'TX-EXACT', 'provider_reference' => 'REF-EXACT']);
    }

    private function lookup(string $receipt, array $extra = [])
    {
        return $this->postJson('/api/v1/admin/orders/receipt-lookup', array_merge(['phone' => '+254712000111', 'receipt' => $receipt], $extra));
    }

    public function test_exact_identifiers_and_issued_receipt_resolve_the_same_payment(): void
    {
        $this->order->forceFill(['created_at' => '2020-01-01'])->save();
        SalesDocument::create(['type' => 'receipt', 'number' => 'RCPT-EXACT', 'status' => 'issued', 'documentable_type' => Order::class, 'documentable_id' => $this->order->id, 'payment_id' => $this->payment->id, 'issued_at' => now()]);
        foreach ([' pay-exact ', 'tx-exact', 'ref-exact', 'rcpt-exact'] as $code) {
            $this->lookup($code)->assertOk()->assertJsonPath('status', 'receipt_matched')->assertJsonPath('payment_id', $this->payment->id);
        }
        $this->lookup('EXACT')->assertJsonPath('status', 'receipt_unmatched');
        SalesDocument::where('number', 'RCPT-EXACT')->update(['status' => 'expired']);
        $this->lookup('RCPT-EXACT')->assertExactJson(['status' => 'receipt_unmatched']);
    }

    public function test_cross_customer_collision_returns_no_identifiers(): void
    {
        $other = Order::create(['order_number' => 'TEST-OTHER', 'status' => 'pending', 'payment_status' => 'pending', 'currency_code' => 'KES', 'subtotal' => 100, 'total_amount' => 100]);
        $other->payments()->create(['payment_number' => 'OTHER-PAY', 'provider_reference' => 'pay-exact', 'payment_method' => 'cash', 'currency_code' => 'KES', 'amount' => 100, 'status' => 'paid']);
        $this->lookup('PAY-EXACT')->assertExactJson(['status' => 'receipt_conflict']);
    }

    public function test_shared_phone_and_wrong_reference_fail_closed(): void
    {
        $this->lookup('PAY-EXACT', ['expected_order_id' => 999999])->assertExactJson(['status' => 'reference_conflict']);
        Customer::create(['first_name' => 'Other', 'last_name' => 'Person', 'phone' => '+254712000111']);
        $this->lookup('PAY-EXACT', ['expected_order_id' => $this->order->id])->assertExactJson(['status' => 'shared_phone']);
    }

    public function test_reversed_payment_cannot_match_and_capability_is_required(): void
    {
        $this->payment->update(['status' => 'voided', 'voided_at' => now()]);
        $this->lookup('PAY-EXACT')->assertJsonPath('status', 'receipt_unmatched');
        $this->staff->revokePermissionTo('orders.receipt_lookup');
        Sanctum::actingAs($this->staff->fresh());
        $this->lookup('PAY-EXACT')->assertForbidden();
    }
    public function test_pending_payment_can_match_but_foreign_and_wrong_order_cannot(): void
    {
        $this->payment->update(['status' => 'pending', 'requires_approval' => true, 'approval_status' => 'pending_review']);
        $this->lookup('PAY-EXACT')->assertJsonPath('status', 'receipt_matched');
        $other = Order::create(['order_number' => 'TEST-WRONG', 'status' => 'pending', 'payment_status' => 'pending', 'currency_code' => 'KES', 'subtotal' => 100, 'total_amount' => 100, 'customer_id' => $this->customer->id]);
        $this->lookup('PAY-EXACT', ['expected_order_id' => $other->id])->assertExactJson(['status' => 'reference_conflict']);
        $this->postJson('/api/v1/admin/orders/receipt-lookup', ['phone' => '+254733000111', 'receipt' => 'PAY-EXACT'])->assertExactJson(['status' => 'receipt_unmatched']);
        SalesDocument::create(['type' => 'receipt', 'number' => 'WRONG-DOCUMENT', 'status' => 'issued', 'documentable_type' => Order::class, 'documentable_id' => $other->id, 'payment_id' => $this->payment->id, 'issued_at' => now()]);
        $this->lookup('WRONG-DOCUMENT')->assertExactJson(['status' => 'receipt_unmatched']);
    }

    public function test_each_scope_is_required_and_international_phone_is_mandatory(): void
    {
        foreach (['orders.receipt_lookup', 'orders.view', 'customers.insights', 'payments.view'] as $missing) {
            $person = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
            foreach (array_diff(['orders.receipt_lookup', 'orders.view', 'customers.insights', 'payments.view'], [$missing]) as $p) $person->givePermissionTo($p);
            Sanctum::actingAs($person);
            $this->lookup('PAY-EXACT')->assertForbidden();
        }
        Sanctum::actingAs($this->staff);
        $this->lookup('PAY-EXACT', ['phone' => '0712000111'])->assertUnprocessable();
    }

    public function test_outlet_scope_intersects_customer_history_and_order_detail(): void
    {
        $mine = \App\Models\Outlet::factory()->create();
        $other = \App\Models\Outlet::factory()->create();
        $this->order->update(['outlet_id' => $other->id]);
        $person = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $role = \Spatie\Permission\Models\Role::findOrCreate('receipt-scope-fixture', 'sanctum');
        $role->data_scope = 'outlet'; $role->save();
        foreach (['orders.receipt_lookup', 'orders.view', 'customers.insights', 'customers.view', 'payments.view'] as $p) $role->givePermissionTo($p);
        $person->assignRole($role);
        $person->outlets()->attach($mine->id);
        Sanctum::actingAs($person->fresh());
        $this->lookup('PAY-EXACT')->assertExactJson(['status' => 'receipt_unmatched']);
    }

    public function test_unusable_and_rejected_payments_fail_closed(): void
    {
        foreach ([['status' => 'failed'], ['status' => 'cancelled'], ['approval_status' => 'rejected'], ['refund_amount' => 1], ['removed_at' => now()]] as $change) {
            $this->payment->forceFill(array_merge(['status' => 'paid', 'approval_status' => null, 'refund_amount' => 0, 'removed_at' => null], $change))->save();
            $this->lookup('PAY-EXACT')->assertExactJson(['status' => 'receipt_unmatched']);
        }
    }

    public function test_lookup_is_not_limited_to_fifty_recent_orders(): void
    {
        for ($n = 0; $n < 51; $n++) {
            Order::create(['order_number' => 'TEST-RECENT-' . $n, 'status' => 'pending', 'payment_status' => 'pending', 'currency_code' => 'KES', 'subtotal' => 100, 'total_amount' => 100, 'customer_id' => $this->customer->id]);
        }
        $this->lookup('PAY-EXACT')->assertJsonPath('status', 'receipt_matched')->assertJsonPath('order_id', $this->order->id);
    }

}
