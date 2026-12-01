<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\Payment;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Storage;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\Concerns\StepsUp;
use Tests\TestCase;

class SalesTransactionSearchTest extends TestCase
{
    use RefreshDatabase, StepsUp;

    private function viewer(string $roleName = 'finance_manager', array $permissions = ['payments.view', 'payments.transactions', 'orders.view', 'quotations.view', 'reports.financial']): User
    {
        $role = Role::findOrCreate($roleName, 'sanctum');
        foreach ($permissions as $name) $role->givePermissionTo(Permission::findOrCreate($name, 'sanctum'));
        $user = User::factory()->create(['status' => 'active']);
        $user->assignRole($role);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);
        $this->stepUp($user);
        return $user;
    }

    public function test_search_and_export_find_the_same_transactions_by_customer_documents_and_payment_reference(): void
    {
        Queue::fake();
        Storage::fake('local');
        config(['audit.downloads.enforce' => false]);
        $this->viewer();

        $order = Order::factory()->create([
            'order_number' => 'ORDER-SEARCH-771', 'customer_first_name' => 'Wanjiku',
            'customer_email' => 'wanjiku@example.test', 'customer_phone' => '+254 712 345 678',
        ]);
        $payment = Payment::factory()->create([
            'order_id' => $order->id, 'payment_number' => 'PAY-SEARCH-771',
            'provider_reference' => 'PROV-SEARCH-771', 'provider_transaction_id' => 'TXN-SEARCH-771',
        ]);
        $other = Payment::factory()->create(['payment_number' => 'PAY-OTHER-987']);
        foreach (['INV-SEARCH-771' => 'invoice', 'RCP-SEARCH-771' => 'receipt'] as $number => $type) {
            DB::table('sales_documents')->insert([
                'number' => $number, 'type' => $type, 'documentable_type' => Order::class,
                'documentable_id' => $order->id, 'payment_id' => $type === 'receipt' ? $payment->id : null,
                'created_at' => now(), 'updated_at' => now(),
            ]);
        }
        DB::table('quotations')->insert([
            'quote_number' => 'QUO-SEARCH-771', 'converted_order_id' => $order->id,
            'created_at' => now(), 'updated_at' => now(),
        ]);

        foreach (['wanjiku@example.test', '0712345678', '345678', '345 678', 'ORDER-SEARCH-771', 'INV-SEARCH-771', 'RCP-SEARCH-771', 'QUO-SEARCH-771', 'PAY-SEARCH-771', 'PROV-SEARCH-771', 'TXN-SEARCH-771'] as $term) {
            $params = http_build_query(['search' => $term]);
            $response = $this->getJson('/api/v1/admin/payment-transactions?' . $params)->assertOk();
            $this->assertSame([$payment->id], collect($response->json('data'))->pluck('id')->all(), $term);
            $csv = $this->get('/api/v1/admin/payment-transactions/export?' . $params)->assertOk()->getContent();
            $this->assertStringContainsString('PAY-SEARCH-771', $csv, $term);
            $this->assertStringNotContainsString($other->payment_number, $csv, $term);
        }

        $this->getJson('/api/v1/admin/payment-transactions?search=%25%25%25')->assertOk()->assertJsonPath('total', 0);
        $this->getJson('/api/v1/admin/payment-transactions?' . http_build_query(['search' => 'PAY-SEARCH-771', 'end_date' => now()->subDay()->toDateString()]))
            ->assertOk()->assertJsonPath('total', 0);
    }

    public function test_a_masked_ledger_viewer_cannot_probe_email_or_phone(): void
    {
        $this->viewer('limited_ledger');
        $order = Order::factory()->create([
            'customer_first_name' => 'hidden@example.test', 'customer_email' => 'hidden@example.test', 'customer_phone' => '0712345678',
        ]);
        Payment::factory()->create([
            'order_id' => $order->id, 'payment_number' => '0712345678',
            'provider_reference' => '0712345678', 'provider_transaction_id' => 'hidden@example.test',
        ]);

        $this->getJson('/api/v1/admin/payment-transactions?' . http_build_query(['search' => 'hidden@example.test']))->assertOk()->assertJsonPath('total', 0);
        $this->getJson('/api/v1/admin/payment-transactions?' . http_build_query(['search' => '0712345678']))->assertOk()->assertJsonPath('total', 0);
        $this->getJson('/api/v1/admin/payment-transactions?' . http_build_query(['search' => 'hidden']))->assertOk()->assertJsonPath('total', 0);
        $this->getJson('/api/v1/admin/payment-transactions?' . http_build_query(['search' => '2345']))->assertOk()->assertJsonPath('total', 0);
    }

    public function test_document_search_respects_the_orders_own_scope(): void
    {
        $viewer = $this->viewer('own_ledger');
        DB::table('roles')->where('name', 'own_ledger')->update(['data_scope' => 'own']);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        $other = User::factory()->create();
        $order = Order::factory()->create(['created_by' => $other->id]);
        Payment::factory()->create(['order_id' => $order->id]);
        DB::table('sales_documents')->insert([
            'number' => 'INV-OTHER-123', 'type' => 'invoice', 'documentable_type' => Order::class,
            'documentable_id' => $order->id, 'created_at' => now(), 'updated_at' => now(),
        ]);
        Sanctum::actingAs($viewer->fresh());
        $this->getJson('/api/v1/admin/payment-transactions?search=INV-OTHER-123')->assertOk()->assertJsonPath('total', 0);
    }

    public function test_a_ledger_only_viewer_cannot_search_order_invoice_or_quotation_details(): void
    {
        Queue::fake();
        Storage::fake('local');
        config(['audit.downloads.enforce' => false]);
        // No roles: the scope resolver treats direct grants as unbounded, so
        // the explicit missing orders.view gate is essential. A quotation
        // grant also must not substitute for it.
        $user = User::factory()->create(['status' => 'active']);
        foreach (['payments.view', 'payments.transactions', 'quotations.view'] as $permission) {
            $user->givePermissionTo(Permission::findOrCreate($permission, 'sanctum'));
        }
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);
        $this->stepUp($user);
        $order = Order::factory()->create(['order_number' => 'ORDER-PRIVATE-8', 'customer_first_name' => 'Privatebuyer']);
        $payment = Payment::factory()->create(['order_id' => $order->id, 'payment_number' => 'PAY-LEDGER-8']);
        DB::table('sales_documents')->insert([
            'number' => 'INV-PRIVATE-8', 'type' => 'invoice', 'documentable_type' => Order::class,
            'documentable_id' => $order->id, 'created_at' => now(), 'updated_at' => now(),
        ]);
        DB::table('quotations')->insert([
            'quote_number' => 'QUO-PRIVATE-8', 'converted_order_id' => $order->id,
            'created_at' => now(), 'updated_at' => now(),
        ]);

        foreach (['ORDER-PRIVATE-8', 'Privatebuyer', 'INV-PRIVATE-8', 'QUO-PRIVATE-8'] as $term) {
            $params = http_build_query(['search' => $term]);
            $this->getJson('/api/v1/admin/payment-transactions?' . $params)->assertOk()->assertJsonPath('total', 0);
            $this->assertStringNotContainsString($payment->payment_number,
                $this->get('/api/v1/admin/payment-transactions/export?' . $params)->assertOk()->getContent());
        }
        $this->getJson('/api/v1/admin/payment-transactions?search=PAY-LEDGER-8')->assertOk()->assertJsonPath('total', 1);
    }

    public function test_order_contact_matching_requires_full_policy_on_both_payment_and_order_surfaces(): void
    {
        $paymentRole = Role::findOrCreate('finance_manager', 'sanctum');
        foreach (['payments.view', 'payments.transactions', 'reports.financial'] as $name) {
            $paymentRole->givePermissionTo(Permission::findOrCreate($name, 'sanctum'));
        }
        // An unknown custom role receives the default masked contact policy.
        $orderRole = Role::findOrCreate('masked_order_reader', 'sanctum');
        $orderRole->givePermissionTo(Permission::findOrCreate('orders.view', 'sanctum'));
        $user = User::factory()->create(['status' => 'active']);
        $user->assignRole([$paymentRole, $orderRole]);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);

        $order = Order::factory()->create([
            'customer_first_name' => 'masked-order@example.test', 'customer_last_name' => '0712345678',
            'customer_email' => 'masked-order@example.test', 'customer_phone' => '0712345678',
        ]);
        Payment::factory()->create(['order_id' => $order->id, 'provider_reference' => 'VISIBLE-PROVIDER-8']);
        foreach (['masked-order@example.test', '0712345678', '345678', '345 678', 'masked-order'] as $term) {
            $this->getJson('/api/v1/admin/payment-transactions?' . http_build_query(['search' => $term]))
                ->assertOk()->assertJsonPath('total', 0);
        }
        $this->getJson('/api/v1/admin/payment-transactions?search=VISIBLE-PROVIDER-8')->assertOk()->assertJsonPath('total', 1);
    }

    public function test_requires_approval_boolean_filters_match_between_list_and_export(): void
    {
        Queue::fake();
        Storage::fake('local');
        config(['audit.downloads.enforce' => false]);
        $this->viewer();
        $waiting = Payment::factory()->create(['payment_number' => 'PAY-WAITING-8', 'requires_approval' => true]);
        $ordinary = Payment::factory()->create(['payment_number' => 'PAY-ORDINARY-8', 'requires_approval' => false]);

        foreach (['true' => [$waiting, $ordinary], '1' => [$waiting, $ordinary], 'false' => [$ordinary, $waiting], '0' => [$ordinary, $waiting]] as $value => [$expected, $excluded]) {
            $params = http_build_query(['requires_approval' => (string) $value]);
            $this->getJson('/api/v1/admin/payment-transactions?' . $params)->assertOk()
                ->assertJsonPath('total', 1)->assertJsonPath('data.0.id', $expected->id);
            $csv = $this->get('/api/v1/admin/payment-transactions/export?' . $params)->assertOk()->getContent();
            $this->assertStringContainsString($expected->payment_number, $csv);
            $this->assertStringNotContainsString($excluded->payment_number, $csv);
        }
    }

    public function test_a_viewer_without_financial_history_remains_limited_to_today_for_list_and_export(): void
    {
        Queue::fake();
        Storage::fake('local');
        config(['audit.downloads.enforce' => false]);
        $this->viewer('today_only', ['payments.view', 'payments.transactions']);
        $today = Payment::factory()->create(['payment_number' => 'PAY-TODAY-8', 'created_at' => now()]);
        $yesterday = Payment::factory()->create(['payment_number' => 'PAY-YESTERDAY-8', 'created_at' => now()->subDay()]);
        $params = http_build_query(['start_date' => now()->subDays(30)->toDateString(), 'end_date' => now()->subDay()->toDateString()]);

        $this->getJson('/api/v1/admin/payment-transactions?' . $params)->assertOk()
            ->assertHeader('X-Money-Window', 'today')->assertJsonPath('total', 1)->assertJsonPath('data.0.id', $today->id);
        $csv = $this->get('/api/v1/admin/payment-transactions/export?' . $params)->assertOk()->getContent();
        $this->assertStringContainsString($today->payment_number, $csv);
        $this->assertStringNotContainsString($yesterday->payment_number, $csv);
    }

    public function test_ledger_permission_is_still_required(): void
    {
        $this->viewer('limited_payment', ['payments.view']);
        $this->getJson('/api/v1/admin/payment-transactions?search=PAY')->assertForbidden();
    }
}
