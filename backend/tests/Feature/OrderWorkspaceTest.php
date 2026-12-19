<?php

namespace Tests\Feature;

use App\Models\Customer;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\Outlet;
use App\Models\Payment;
use App\Models\SalesDocument;
use App\Models\User;
use App\Services\ActivityLogService;
use App\Services\Auth\StepUp;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Crypt;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

final class OrderWorkspaceTest extends TestCase
{
    use RefreshDatabase;

    public function test_pos_payment_creation_does_not_look_like_a_second_order(): void
    {
        Artisan::call('permission:sync');
        $cashier = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $cashier->assignRole(Role::findOrCreate('super_admin', 'sanctum'));
        Sanctum::actingAs($cashier);

        $order = Order::factory()->create(['created_by' => $cashier->id]);
        $payment = Payment::factory()->create(['order_id' => $order->id]);
        ActivityLogService::log('pos_payment_recorded', $order, [], null, $cashier, required: true);

        $response = $this->getJson("/api/v1/admin/orders/{$order->id}/workspace")->assertOk();
        $this->assertSame(['Recorded a POS payment', 'Created the order'],
            array_column($response->json('activity'), 'summary'));

        $this->assertDatabaseHas('activity_log', [
            'subject_type' => Payment::class, 'subject_id' => $payment->id, 'event' => 'created',
        ]);
    }

    public function test_key_events_show_receipt_changes_and_actor_profiles(): void
    {
        Artisan::call('permission:sync');
        $owner = User::factory()->create([
            'status' => 'active', 'user_type' => 'staff',
            'avatar_url' => 'https://example.test/storage/avatars/staff.png',
        ]);
        $owner->assignRole(Role::findOrCreate('super_admin', 'sanctum'));
        Sanctum::actingAs($owner);
        $neema = User::factory()->create(['email' => config('pos.agent_user_email')]);
        $order = Order::factory()->create(['created_by' => $owner->id]);
        ActivityLogService::log('payment_recorded', $order, [], null, $owner, required: true);
        ActivityLogService::log('order_items_edited', $order, [
            'added' => [['product_name' => 'New item']],
            'removed' => [['product_name' => 'Old item']],
            'updated' => [['from' => ['unit_price' => 500], 'to' => ['unit_price' => 600]]],
            'old_discount_amount' => 0, 'new_discount_amount' => 10,
        ], null, $neema, required: true);
        ActivityLogService::log('refunded', $order, [], null, $owner, required: true);
        ActivityLogService::log('updated', $order, [], null, $owner, required: true);
        $payment = Payment::factory()->create(['order_id' => $order->id]);
        ActivityLogService::log('payment_removed', $payment, [], null, $owner, required: true);
        $otherPayment = Payment::factory()->create(['order_id' => Order::factory()->create()->id]);
        ActivityLogService::log('payment_reversed', $otherPayment, [], null, $owner, required: true);

        $workspace = $this->getJson("/api/v1/admin/orders/{$order->id}/workspace")->assertOk();
        $activity = collect($workspace->json('activity'))->keyBy('event');
        $this->assertSame($activity['order_items_edited']['created_at'], $workspace->json('last_served_at'));
        $this->assertFalse($activity->has('updated'));
        $this->assertFalse($activity->has('payment_reversed'));
        $this->assertSame('Removed an incorrect payment', $activity['payment_removed']['summary']);
        $this->assertSame('Recorded a payment', $activity['payment_recorded']['summary']);
        $this->assertSame($owner->avatar_url, $activity['payment_recorded']['actor_profile']['avatar_url']);
        $this->assertSame('Recorded a refund', $activity['refunded']['summary']);
        $this->assertSame('neema', $activity['order_items_edited']['actor_profile']['kind']);
        $this->assertSame('Added 1 item · Removed 1 item · Changed item prices · Changed the discount',
            $activity['order_items_edited']['summary']);
    }

    public function test_order_contact_and_notes_are_audited_without_rewriting_the_receipt(): void
    {
        Artisan::call('permission:sync');
        $owner = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $owner->assignRole(Role::findOrCreate('super_admin', 'sanctum'));
        Sanctum::actingAs($owner);
        $client = User::factory()->create(['first_name' => 'Original', 'last_name' => 'Customer']);
        $customer = Customer::create(['user_id' => $client->id, 'first_name' => 'Original', 'last_name' => 'Customer']);
        $outlet = Outlet::factory()->create();
        $order = Order::factory()->create(['customer_id' => $customer->id, 'user_id' => $client->id, 'outlet_id' => $outlet->id, 'created_by' => $owner->id, 'status' => 'completed']);
        $prior = Order::factory()->create(['customer_id' => $customer->id, 'outlet_id' => $outlet->id, 'status' => 'completed', 'created_at' => now()->subDay()]);
        OrderItem::create(['order_id' => $prior->id, 'product_name' => 'Training wafers', 'sku' => 'EXAMPLE', 'quantity' => 2,
            'unit_price' => 300, 'subtotal' => 600, 'total_price' => 600]);
        Order::factory()->create(['customer_id' => $customer->id, 'status' => 'voided']);
        $unrelated = Order::factory()->create(['status' => 'completed']);
        $payment = Payment::create(['order_id' => $order->id, 'payment_method' => 'cash', 'amount' => '500.00', 'currency_code' => 'KES', 'status' => 'paid']);
        $receipt = SalesDocument::create(['type' => SalesDocument::RECEIPT, 'number' => 'RCP-TEST-WORKSPACE',
            'status' => 'issued', 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'payment_id' => $payment->id,
            'amount' => '500.00', 'currency_code' => 'KES', 'issued_at' => now(), 'snapshot' => ['customer_name' => 'Original Customer']]);

        $url = '/api/v1/admin/orders/'.$order->id;
        $changes = [
            'customer_first_name' => 'Corrected', 'customer_last_name' => 'Customer',
            'customer_phone' => '+254712000111', 'customer_email' => 'billing@example.test',
            'reason' => 'Verified with the fictional customer', 'revision' => 0,
        ];
        $this->getJson($url.'/workspace')->assertOk()->assertJsonPath('can_edit_billing', true)
            ->assertJsonPath('billing.customer_first_name', 'Original')->assertJsonPath('purchases.total', 1)
            ->assertJsonPath('purchases.data.0.id', $prior->id)
            ->assertJsonPath('purchases.data.0.items.0.name', 'Training wafers')->assertJsonMissing(['id' => $unrelated->id, 'number' => $unrelated->order_number]);
        $this->patchJson($url.'/customer-details', $changes)->assertForbidden()->assertJsonPath('code', 'step_up_required');
        app(StepUp::class)->confirmFor($owner, null);
        $this->patchJson($url.'/customer-details', $changes)->assertOk();
        $this->patchJson($url.'/customer-details', $changes)->assertConflict();
        $this->postJson($url.'/notes', ['note' => 'Check collection instructions', 'is_internal' => true])->assertOk();
        $data = $this->getJson($url.'/workspace')->assertOk()->assertJsonPath('billing.customer_first_name', 'Corrected')
            ->assertJsonPath('billing.customer_phone', '+254712000111')->assertJsonPath('billing.customer_email', 'billing@example.test')
            ->assertJsonPath('billing_phone_country', 'KE')
            ->assertJsonFragment(['summary' => 'Corrected customer details · name, phone, email'])->assertJsonFragment(['summary' => 'Added a note'])
            ->json();
        $this->assertGreaterThan(0, $data['billing_revision']);
        $entry = DB::table('activity_log')->where('id', $data['billing_revision'])->sole();
        $record = json_decode(Crypt::decryptString(json_decode($entry->properties, true)['contact_change_record']), true);
        $this->assertSame($owner->id, (int) $entry->causer_id);
        $this->assertSame('Original', $record['before']['customer_first_name']);
        $this->assertSame('Corrected', $record['after']['customer_first_name']);
        $this->assertSame('Original', $client->fresh()->first_name);
        $this->assertSame($order->user_id, $order->fresh()->user_id);
        $this->assertSame('Original Customer', $receipt->fresh()->snapshot['customer_name']);
        $this->assertSame('500.00', $payment->fresh()->amount);

        $viewer = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $viewer->givePermissionTo(['orders.view', 'orders.edit']);
        Sanctum::actingAs($viewer);
        app(StepUp::class)->confirmFor($viewer, null);
        $this->patchJson($url.'/customer-details', $changes)->assertStatus(403);

        $manager = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $manager->assignRole(Role::findOrCreate('outlet_manager', 'sanctum'));
        $manager->outlets()->attach($outlet->id);
        Sanctum::actingAs($manager);
        app(StepUp::class)->confirmFor($manager, null);
        $this->getJson($url.'/workspace')->assertOk()->assertJsonPath('can_edit_billing', true);
        $this->patchJson($url.'/customer-details', array_replace($changes, [
            'revision' => $data['billing_revision'], 'customer_first_name' => 'Verified',
        ]))->assertOk();
        $outside = Order::factory()->create(['outlet_id' => Outlet::factory()->create()->id, 'status' => 'completed']);
        $this->patchJson('/api/v1/admin/orders/'.$outside->id.'/customer-details', $changes)->assertNotFound();
    }
}
