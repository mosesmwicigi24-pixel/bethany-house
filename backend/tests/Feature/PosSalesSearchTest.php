<?php

namespace Tests\Feature;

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

class PosSalesSearchTest extends TestCase
{
    use RefreshDatabase;

    private function actor(string $roleName, Outlet $outlet): User
    {
        $role = Role::findOrCreate($roleName, 'sanctum');
        foreach (['pos.access', 'orders.view'] as $name) {
            $role->givePermissionTo(Permission::findOrCreate($name, 'sanctum'));
        }
        $user = User::factory()->create(['status' => 'active']);
        $user->assignRole($role);
        $user->outlets()->attach($outlet->id);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);
        return $user;
    }

    private function sale(Outlet $outlet, User $cashier, string $receipt, $at): Order
    {
        $order = Order::factory()->create([
            'outlet_id' => $outlet->id, 'created_by' => $cashier->id, 'order_type' => 'pos',
            'created_at' => $at, 'customer_first_name' => 'Example', 'customer_last_name' => 'Customer',
        ]);
        DB::table('sales_documents')->insert([
            'type' => 'receipt', 'number' => $receipt, 'documentable_type' => Order::class,
            'documentable_id' => $order->id, 'created_at' => now(), 'updated_at' => now(),
        ]);
        return $order;
    }

    private function search(array $filters)
    {
        return $this->getJson('/api/v1/admin/pos/sales?' . http_build_query($filters));
    }

    public function test_receipt_search_runs_before_pagination_and_keeps_cashier_outlet_and_date_boundaries(): void
    {
        $outlet = Outlet::factory()->create();
        $elsewhere = Outlet::factory()->create();
        $cashier = $this->actor('pos_clerk', $outlet);
        $otherCashier = User::factory()->create();
        $today = today();

        // The older matching order is outside page one of the unfiltered list.
        $older = $this->sale($outlet, $cashier, 'RCP-SEARCH-OLDER', $today->copy()->addHours(8));
        $older->update(['customer_phone' => '+254 727 891 989']);
        $newer = $this->sale($outlet, $cashier, 'RCP-SEARCH-NEWER', $today->copy()->addHours(9));
        $otherCashierSale = $this->sale($outlet, $otherCashier, 'RCP-SEARCH-OTHER', $today->copy()->addHours(10));
        $otherCashierSale->update(['customer_phone' => '0727 891 989']);
        $otherOutletSale = $this->sale($elsewhere, $cashier, 'RCP-SEARCH-OUTLET', $today->copy()->addHours(10));
        $otherOutletSale->update(['customer_phone' => '0727-891-989']);
        $yesterday = $this->sale($outlet, $cashier, 'RCP-SEARCH-PAST', $today->copy()->subDay()->addHours(9));

        $base = ['outlet_id' => $outlet->id, 'my_orders_only' => 1, 'date' => $today->toDateString(), 'per_page' => 1];
        $this->search($base)->assertOk()->assertJsonPath('data.0.id', $newer->id);
        $this->search($base + ['search' => 'RCP-SEARCH-OLDER'])->assertOk()
            ->assertJsonPath('meta.total', 1)->assertJsonPath('data.0.id', $older->id);
        $this->search($base + ['search' => '891 989'])->assertOk()
            ->assertJsonPath('meta.total', 1)->assertJsonPath('data.0.id', $older->id);

        $page1 = $this->search($base + ['search' => 'RCP-SEARCH', 'page' => 1])->assertOk();
        $page2 = $this->search($base + ['search' => 'RCP-SEARCH', 'page' => 2])->assertOk();
        $page1->assertJsonPath('meta.total', 2)->assertJsonPath('data.0.id', $newer->id);
        $page2->assertJsonPath('meta.total', 2)->assertJsonPath('data.0.id', $older->id);
        $this->search($base + ['search' => 'RCP-SEARCH-PAST'])->assertOk()->assertJsonPath('meta.total', 0);
        $this->search([
            'outlet_id' => $outlet->id, 'my_orders_only' => 1, 'search' => 'RCP-SEARCH-PAST',
            'start_date' => $today->copy()->subDay()->toDateString(), 'end_date' => $today->toDateString(),
        ])->assertOk()->assertJsonPath('meta.total', 1)->assertJsonPath('data.0.id', $yesterday->id);
        $this->search(['outlet_id' => $elsewhere->id, 'my_orders_only' => 1, 'search' => 'RCP-SEARCH-OUTLET'])
            ->assertForbidden();
    }

    public function test_masked_contact_role_cannot_find_a_sale_by_hidden_email_or_phone(): void
    {
        $outlet = Outlet::factory()->create();
        $cashier = $this->actor('restricted_pos_search', $outlet);
        $sale = $this->sale($outlet, $cashier, 'RCP-MASK-EXAMPLE', now());
        $sale->update(['customer_email' => 'hidden-pos@example.test', 'customer_phone' => '0712345678']);
        $base = ['outlet_id' => $outlet->id, 'my_orders_only' => 1];

        $this->search($base + ['search' => 'hidden-pos@example.test'])->assertOk()->assertJsonPath('meta.total', 0);
        $this->search($base + ['search' => '0712345678'])->assertOk()->assertJsonPath('meta.total', 0);
        $this->search($base + ['search' => '345678'])->assertOk()->assertJsonPath('meta.total', 0);
        $this->search($base + ['search' => 'RCP-MASK-EXAMPLE'])->assertOk()->assertJsonPath('meta.total', 1);
    }
}
