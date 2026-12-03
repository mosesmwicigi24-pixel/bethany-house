<?php

namespace Tests\Feature;

use App\Models\InterestCart;
use App\Models\Order;
use App\Models\Outlet;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

class InterestCartSalesSearchTest extends TestCase
{
    use RefreshDatabase;

    private function actor(string $name, string $scope, ?Outlet $outlet = null): User
    {
        $role = Role::findOrCreate($name, 'sanctum');
        $role->givePermissionTo(Permission::findOrCreate('orders.view', 'sanctum'));
        DB::table('roles')->where('id', $role->id)->update(['data_scope' => $scope]);
        $user = User::factory()->create();
        $user->assignRole($role->fresh());
        if ($outlet) $user->outlets()->attach($outlet->id);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        return $user;
    }

    private function cart(string $token, array $attributes = []): InterestCart
    {
        return InterestCart::create(array_merge(['token' => $token, 'channel' => 'web', 'status' => 'active_cart', 'items' => []], $attributes));
    }

    private function find(string $term): array
    {
        return collect($this->getJson('/api/v1/admin/interest-carts?' . http_build_query(['q' => $term]))->assertOk()->json('data'))->pluck('id')->all();
    }

    public function test_bounded_search_filters_linked_outlet_carts_and_preserves_exact_token_exception(): void
    {
        $outlet = Outlet::factory()->create();
        $otherOutlet = Outlet::factory()->create();
        $user = $this->actor('pos_clerk', 'own', $outlet);
        $mine = Order::factory()->create(['created_by' => $user->id, 'outlet_id' => $outlet->id, 'customer_email' => 'alice@example.test']);
        $colleague = Order::factory()->create(['created_by' => User::factory()->create()->id, 'outlet_id' => $outlet->id, 'customer_email' => 'other@example.test']);
        $outside = Order::factory()->create(['created_by' => $user->id, 'outlet_id' => $otherOutlet->id, 'customer_email' => 'outside@example.test']);
        $a = $this->cart('BH-ALICE111', ['name' => 'Alice', 'phone' => '0712345678', 'order_ref' => $mine->order_number]);
        $this->cart('BH-OTHER111', ['name' => 'Other', 'order_ref' => $colleague->order_number]);
        $this->cart('BH-OUTSIDE1', ['name' => 'Alice Outside', 'order_ref' => $outside->order_number]);
        $exact = $this->cart('BH-EXACT111', ['name' => 'Unlinked']);
        $bare = $this->cart('bare_001', ['name' => 'Bare token']);

        $this->assertSame([$a->id], $this->find('Alice'), 'a name search must not return all linked carts');
        $this->assertSame([$a->id], $this->find('alice@example.test'), 'a linked visible order can match email');
        $this->assertSame([], $this->find('outside@example.test'), 'another outlet remains hidden');
        $this->assertSame([], $this->find('other@example.test'), 'another user’s order email stays outside own scope');
        $this->assertSame([$a->id], $this->find('+254712345678'));
        $this->assertSame([$a->id], $this->find('345 678'));
        $this->assertSame([$exact->id], $this->find('exact111'), 'whole token opens the unlinked cart');
        $this->assertSame([$exact->id], $this->find('bH-ExAcT111'), 'prefixed stored token matches mixed-case prefix');
        $this->assertSame([$bare->id], $this->find('bH-bArE_001'), 'bare stored token matches a prefixed mixed-case search');
        $this->assertSame([$bare->id], $this->find('BARE_001'), 'bare token matches case-insensitively with a literal underscore');
        $this->assertSame([], $this->find('no-such-customer'));
        $this->assertSame([], $this->find('%%%'));
    }

    public function test_unbounded_search_finds_linked_order_receipt_and_inclusive_cart_dates(): void
    {
        $this->actor('finance_manager', 'all');
        $order = Order::factory()->create(['order_number' => 'POS-EXAMPLE-88', 'customer_email' => 'reader@example.test']);
        $cart = $this->cart('BH-LINKED88', ['order_ref' => $order->order_number]);
        DB::table('interest_carts')->where('id', $cart->id)->update(['created_at' => '2026-03-01 12:00:00']);
        DB::table('sales_documents')->insert(['type' => 'receipt', 'number' => 'RCP-LINKED-88', 'documentable_type' => Order::class, 'documentable_id' => $order->id, 'issued_at' => now(), 'status' => 'issued', 'currency_code' => 'KES']);
        foreach (['reader@example.test', 'POS-EXAMPLE-88', 'RCP-LINKED-88'] as $term) $this->assertSame([$cart->id], $this->find($term));
        $this->getJson('/api/v1/admin/interest-carts?start_date=2026-03-01&end_date=2026-03-01')->assertOk()->assertJsonCount(1, 'data');
        $this->getJson('/api/v1/admin/interest-carts?start_date=2026-03-02')->assertOk()->assertJsonCount(0, 'data');
        $this->getJson('/api/v1/admin/interest-carts?start_date=invalid')->assertUnprocessable();
        $this->getJson('/api/v1/admin/interest-carts?start_date=2026-03-02&end_date=2026-03-01')->assertUnprocessable();
    }

    public function test_masked_viewer_cannot_probe_hidden_contacts_in_cart_free_text(): void
    {
        $outlet = Outlet::factory()->create();
        $user = $this->actor('interest_masked', 'own', $outlet);
        $order = Order::factory()->create(['created_by' => $user->id, 'outlet_id' => $outlet->id, 'customer_email' => 'hidden@example.test']);
        $this->cart('BH-MASKED11', ['name' => 'hidden@example.test', 'phone' => '0712345678', 'order_ref' => $order->order_number]);
        $this->cart('BH-0712345678', ['name' => 'Private token']);
        $numeric = $this->cart('12345678', ['name' => 'Numeric token']);
        $numericPrefixed = $this->cart('BH-98765432', ['name' => 'Prefixed numeric token']);
        foreach (['hidden', 'hidden@example.test', '0712345678', '2345'] as $term) $this->assertSame([], $this->find($term));
        $this->assertCount(1, $this->find('BH-MASKED11'));
        $this->assertSame([$numeric->id], $this->find('12345678'), 'a bare numeric exact token remains usable');
        $this->assertSame([$numeric->id], $this->find('BH-12345678'), 'a bare numeric token accepts the BH prefix');
        $this->assertSame([$numericPrefixed->id], $this->find('98765432'), 'a prefixed numeric token accepts its bare form');
        $this->assertSame([], $this->find('BH-0712345678'), 'an exact token cannot reveal a masked phone embedded in it');
        $this->assertSame([], $this->find('0712345678'), 'a bare phone-shaped exact token cannot reveal a masked phone');
    }
}
