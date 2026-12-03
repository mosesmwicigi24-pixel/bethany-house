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

class SalesSearchTest extends TestCase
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

    public function test_scoped_orders_can_be_found_by_documents_contact_and_transaction(): void
    {
        $this->viewer('super_admin', ['orders.view', 'quotations.view', 'payments.view', 'payments.transactions']);
        $order = Order::factory()->create(['order_number' => 'ORD-SEARCH-1', 'customer_email' => 'reader@example.test', 'customer_phone' => '0712345678']);
        Quotation::create(['quote_number' => 'QUO-SEARCH-1', 'converted_order_id' => $order->id]);
        foreach (['invoice' => 'INV-SEARCH-1', 'receipt' => 'RCP-SEARCH-1'] as $type => $number) {
            DB::table('sales_documents')->insert(['type' => $type, 'number' => $number, 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        }
        Payment::create(['order_id' => $order->id, 'payment_number' => 'PAY-SEARCH-1', 'provider_reference' => 'MPESA-SEARCH-1', 'payment_method' => 'mpesa', 'amount' => 100, 'currency_code' => 'KES']);
        foreach (['reader@example.test', '+254712345678', 'QUO-SEARCH-1', 'INV-SEARCH-1', 'RCP-SEARCH-1', 'MPESA-SEARCH-1'] as $term) {
            $ids = collect($this->getJson('/api/v1/admin/orders?search=' . urlencode($term))->assertOk()->json('data'))->pluck('id');
            $this->assertTrue($ids->contains($order->id), "Missing match for {$term}");
            $this->assertCount(1, $ids, 'Related records must not duplicate an order.');
        }
        foreach (['ORD-SEARCH-1', 'reader@example.test', 'QUO-SEARCH-1', 'RCP-SEARCH-1', 'MPESA-SEARCH-1'] as $term) {
            $this->getJson('/api/v1/admin/invoices?search=' . urlencode($term))->assertOk()->assertJsonCount(1, 'data');
        }
        foreach (['ORD-SEARCH-1', 'INV-SEARCH-1', 'RCP-SEARCH-1'] as $term) {
            $this->getJson('/api/v1/admin/quotations?search=' . urlencode($term))->assertOk()->assertJsonCount(1, 'data');
        }
    }

    public function test_masked_role_cannot_find_hidden_contact_by_guessing_it(): void
    {
        $this->viewer('custom_masked', ['orders.view', 'quotations.view']);
        Order::factory()->create(['order_number' => 'ORD-PRIVACY', 'customer_email' => 'hidden@example.test', 'customer_phone' => '0712345678']);
        Quotation::create(['quote_number' => 'QUO-PRIVACY', 'customer_email' => 'hidden@example.test', 'customer_phone' => '0712345678']);
        foreach (['hidden@example.test', '0712345678', '345678', '345 678'] as $term) {
            $this->getJson('/api/v1/admin/orders?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
            $this->getJson('/api/v1/admin/quotations?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
        }
    }

    public function test_partial_phone_finds_formatted_contacts_across_orders_invoices_and_quotations(): void
    {
        $this->viewer('super_admin', ['orders.view', 'quotations.view']);
        $order = Order::factory()->create([
            'order_number' => 'ORD-PHONE-PARTIAL', 'customer_phone' => '+254 727 891 989',
        ]);
        DB::table('sales_documents')->insert([
            'type' => 'invoice', 'number' => 'INV-PHONE-PARTIAL', 'documentable_type' => Order::class,
            'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES',
        ]);
        $linked = Quotation::create(['quote_number' => 'QUO-PHONE-LINKED', 'converted_order_id' => $order->id]);
        $standalone = Quotation::create(['quote_number' => 'QUO-PHONE-DIRECT', 'customer_phone' => '0727-891-989']);
        Order::factory()->create(['order_number' => 'ORD-PHONE-OTHER', 'customer_phone' => '+254 700 111 222']);
        Quotation::create(['quote_number' => 'QUO-PHONE-OTHER', 'customer_phone' => '0700 111 222']);

        foreach (['891989', '891 989', '891-989'] as $term) {
            $query = http_build_query(['search' => $term]);
            $this->getJson('/api/v1/admin/orders?' . $query)->assertOk()
                ->assertJsonCount(1, 'data')->assertJsonPath('data.0.id', $order->id);
            $this->getJson('/api/v1/admin/invoices?' . $query)->assertOk()
                ->assertJsonCount(1, 'data')->assertJsonPath('data.0.order.id', $order->id);
            $ids = collect($this->getJson('/api/v1/admin/quotations?' . $query)->assertOk()->json('data'))->pluck('id')->sort()->values()->all();
            $expected = collect([$linked->id, $standalone->id])->sort()->values()->all();
            $this->assertSame($expected, $ids, "Quotation matches for {$term}");
        }
        foreach (['891988', '89'] as $term) {
            $query = http_build_query(['search' => $term]);
            foreach (['orders', 'invoices', 'quotations'] as $path) {
                $this->getJson('/api/v1/admin/' . $path . '?' . $query)->assertOk()->assertJsonCount(0, 'data');
            }
        }
    }

    public function test_partial_phone_matching_respects_order_owner_scope(): void
    {
        // pos_clerk can see contacts but remains restricted to its own orders.
        $viewer = $this->viewer('pos_clerk', ['orders.view'], 'own');
        $mine = Order::factory()->create(['created_by' => $viewer->id, 'customer_phone' => '+254 727 891 989']);
        Order::factory()->create(['created_by' => User::factory()->create()->id, 'customer_phone' => '0727 891 989']);

        $this->getJson('/api/v1/admin/orders?search=891989')->assertOk()
            ->assertJsonCount(1, 'data')->assertJsonPath('data.0.id', $mine->id);
    }

    public function test_short_formatted_digit_queries_do_not_search_phone_fields(): void
    {
        $this->viewer('super_admin', ['orders.view', 'quotations.view']);
        $order = Order::factory()->create(['order_number' => 'ORD-SHORT-PHONE', 'customer_phone' => '0727-89-1989']);
        DB::table('sales_documents')->insert([
            'type' => 'invoice', 'number' => 'INV-SHORT-PHONE', 'documentable_type' => Order::class,
            'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES',
        ]);
        Quotation::create(['quote_number' => 'QUO-SHORT-PHONE', 'customer_phone' => '0727-89-1989']);

        foreach (['89', '89-'] as $term) {
            foreach (['orders', 'invoices', 'quotations'] as $path) {
                $this->getJson('/api/v1/admin/' . $path . '?' . http_build_query(['search' => $term]))
                    ->assertOk()->assertJsonCount(0, 'data');
            }
        }
    }

    public function test_partial_phone_search_keeps_each_sales_channel_filter(): void
    {
        $this->viewer('super_admin', ['orders.view']);
        foreach (['till', 'web', 'chat', 'quoted'] as $bucket) {
            $order = Order::factory()->create(['customer_phone' => '+254 727 891 989']);
            // Set the persisted bucket directly so the fixture describes the
            // existing list page independent of order-creation observers.
            DB::table('orders')->where('id', $order->id)->update(['sales_bucket' => $bucket]);
            $expected[$bucket] = $order->id;
        }

        foreach ($expected as $bucket => $id) {
            $query = http_build_query(['search' => '891989', 'sales_channel' => $bucket]);
            $this->getJson('/api/v1/admin/orders?' . $query)->assertOk()
                ->assertJsonCount(1, 'data')->assertJsonPath('data.0.id', $id);
        }
    }

    public function test_masked_contact_terms_cannot_be_inferred_from_free_text_identifiers_or_names(): void
    {
        $this->viewer('restricted_masked', ['orders.view', 'quotations.view']);
        $order = Order::factory()->create(['order_number' => '0712345678', 'customer_first_name' => 'hidden@example.test']);
        foreach (['receipt' => 'hidden@example.test', 'invoice' => '0712345678'] as $type => $number) {
            DB::table('sales_documents')->insert(['type' => $type, 'number' => $number, 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        }
        Quotation::create(['quote_number' => '0712345678', 'customer_first_name' => 'hidden@example.test']);
        foreach (['hidden@example.test', '0712345678', '071', 'hidden', 'example'] as $term) {
            $this->getJson('/api/v1/admin/orders?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
            $this->getJson('/api/v1/admin/quotations?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
            $this->getJson('/api/v1/admin/invoices?search=' . urlencode($term))->assertOk()->assertJsonCount(0, 'data');
        }
        $safe = Order::factory()->create(['order_number' => 'ORD-SAFE-23', 'customer_first_name' => 'Grace']);
        $this->getJson('/api/v1/admin/orders?search=ORD-SAFE-23')->assertOk()->assertJsonPath('data.0.id', $safe->id);
        $this->getJson('/api/v1/admin/orders?search=Grace')->assertOk()->assertJsonPath('data.0.id', $safe->id);
        $realistic = Order::factory()->create(['order_number' => 'POS-261201-82ABC']);
        DB::table('sales_documents')->insert(['type' => 'invoice', 'number' => 'INV-20261130-0001', 'documentable_type' => Order::class, 'documentable_id' => $realistic->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        $this->getJson('/api/v1/admin/orders?search=POS-261201-82ABC')->assertOk()->assertJsonPath('data.0.id', $realistic->id);
        $this->getJson('/api/v1/admin/orders?search=INV-20261130-0001')->assertOk()->assertJsonPath('data.0.id', $realistic->id);
        $this->getJson('/api/v1/admin/invoices?search=INV-20261130-0001')->assertOk()->assertJsonPath('data.0.order.id', $realistic->id);
    }

    public function test_search_treats_like_wildcards_as_literal_characters(): void
    {
        $this->viewer('super_admin', ['orders.view', 'quotations.view']);
        Order::factory()->create(['order_number' => 'ORD-NORMAL-123']);
        Quotation::create(['quote_number' => 'QUO-NORMAL-123']);
        $this->getJson('/api/v1/admin/orders?search=%25%25%25')->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/quotations?search=%25%25%25')->assertOk()->assertJsonCount(0, 'data');
    }

    public function test_document_and_transaction_matching_never_escapes_own_order_scope(): void
    {
        $viewer = $this->viewer('search_own', ['orders.view', 'payments.transactions'], 'own');
        $other = User::factory()->create();
        $mine = Order::factory()->create(['created_by' => $viewer->id]);
        $theirs = Order::factory()->create(['created_by' => $other->id]);
        foreach ([$mine, $theirs] as $order) {
            DB::table('sales_documents')->insert(['type' => 'receipt', 'number' => 'RCP-SCOPE-' . $order->id, 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        }
        $this->getJson('/api/v1/admin/orders?search=RCP-SCOPE-' . $theirs->id)->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/orders?search=RCP-SCOPE-' . $mine->id)->assertOk()->assertJsonCount(1, 'data');
    }

    public function test_invoice_and_quotation_date_filters_are_applied(): void
    {
        $this->viewer('super_admin', ['orders.view', 'quotations.view']);
        $order = Order::factory()->create();
        DB::table('sales_documents')->insert(['type' => 'invoice', 'number' => 'INV-DATE', 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => '2026-03-01 12:00:00', 'status' => 'issued', 'currency_code' => 'KES']);
        $quote = Quotation::create(['quote_number' => 'QUO-DATE']);
        $quote->created_at = '2026-03-01 12:00:00'; $quote->save();
        foreach (['invoices', 'quotations'] as $path) {
            $this->getJson("/api/v1/admin/{$path}?start_date=2026-03-02")->assertOk()->assertJsonCount(0, 'data');
            $this->getJson("/api/v1/admin/{$path}?start_date=2026-03-01&end_date=2026-03-01")->assertOk()->assertJsonCount(1, 'data');
            $this->getJson("/api/v1/admin/{$path}?start_date=not-a-date")->assertUnprocessable();
        }
    }

    public function test_payment_reference_matches_require_transaction_access_and_obey_today_window(): void
    {
        $viewer = $this->viewer('pos_clerk', ['orders.view', 'payments.view', 'payments.transactions']);
        $old = Order::factory()->create(['created_by' => $viewer->id]);
        $new = Order::factory()->create(['created_by' => $viewer->id]);
        $payment = Payment::create(['order_id' => $old->id, 'payment_number' => 'PAY-OLD-TEST', 'provider_reference' => 'MPESA-OLD-TEST', 'payment_method' => 'mpesa', 'amount' => 10, 'currency_code' => 'KES']);
        $payment->created_at = now()->subDays(3); $payment->save();
        Payment::create(['order_id' => $new->id, 'payment_number' => 'PAY-NEW-TEST', 'provider_reference' => 'MPESA-NEW-TEST', 'payment_method' => 'mpesa', 'amount' => 10, 'currency_code' => 'KES']);
        $this->getJson('/api/v1/admin/orders?search=MPESA-OLD-TEST')->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/orders?search=MPESA-NEW-TEST')->assertOk()->assertJsonCount(1, 'data');
        $this->viewer('search_no_payments', ['orders.view']);
        $this->getJson('/api/v1/admin/orders?search=MPESA-NEW-TEST')->assertOk()->assertJsonCount(0, 'data');
    }
}
