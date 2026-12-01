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

class PendingQueueSearchTest extends TestCase
{
    use RefreshDatabase;

    private function actor(string $name = 'finance_manager', string $scope = 'all', ?Outlet $outlet = null): User
    {
        $role = Role::findOrCreate($name, 'sanctum');
        $role->givePermissionTo(Permission::findOrCreate('orders.view', 'sanctum'));
        DB::table('roles')->where('id', $role->id)->update(['data_scope' => $scope]);
        $user = User::factory()->create(['status' => 'active']);
        $user->assignRole($role);
        if ($outlet) $user->outlets()->attach($outlet->id);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user->fresh());
        return $user;
    }

    private function queue(array $params = [])
    {
        return $this->getJson('/api/v1/admin/orders/pending-queue' . ($params ? '?' . http_build_query($params) : ''));
    }

    public function test_search_finds_a_row_beyond_the_cap_without_changing_totals_or_duplicate_flags(): void
    {
        $this->actor();
        $target = Order::factory()->create([
            'order_number' => 'PENDING-LOW-PRIORITY', 'status' => 'pending', 'payment_status' => 'pending',
            'currency_code' => 'KES', 'total_amount' => 1, 'customer_phone' => '0712345678',
            'created_at' => now()->subDay(),
        ]);
        Order::factory()->create([
            'status' => 'pending', 'payment_status' => 'pending', 'currency_code' => 'KES',
            'total_amount' => 2000, 'customer_phone' => '+254 712 345 678', 'created_at' => now()->subDay(),
        ]);
        Order::factory()->count(499)->create([
            'status' => 'pending', 'payment_status' => 'pending', 'currency_code' => 'KES',
            'total_amount' => 2000, 'customer_phone' => null, 'created_at' => now()->subDay(),
        ]);

        $all = $this->queue()->assertOk()->json();
        $this->assertSame(501, $all['summary']['total_count']);
        $this->assertSame(501, $all['matches']['total_count']);
        $this->assertCount(500, $all['rows']);
        $this->assertNotContains($target->id, array_column($all['rows'], 'id'));

        $filtered = $this->queue(['search' => 'PENDING-LOW-PRIORITY'])->assertOk()->json();
        $this->assertSame($all['summary'], $filtered['summary'], 'search must not change queue-wide financial summary');
        $this->assertSame(1, $filtered['matches']['total_count']);
        $this->assertSame($target->id, $filtered['rows'][0]['id']);
        $this->assertTrue($filtered['rows'][0]['possible_duplicate'], 'duplicate remains visible even when its peer is filtered out');

        $phoneFiltered = $this->queue(['search' => '345 678'])->assertOk()->json();
        $this->assertSame($all['summary'], $phoneFiltered['summary']);
        $this->assertSame(2, $phoneFiltered['matches']['total_count']);
        $this->assertContains($target->id, array_column($phoneFiltered['rows'], 'id'), 'partial phone search must run before the 500-row cap');
    }

    public function test_date_search_keeps_whole_queue_summary_and_rejects_an_invalid_range(): void
    {
        $this->actor();
        $past = Order::factory()->create(['status' => 'pending', 'payment_status' => 'pending', 'created_at' => now()->subDays(3)]);
        Order::factory()->create(['status' => 'pending', 'payment_status' => 'pending', 'created_at' => now()->subDay()]);
        $result = $this->queue(['start_date' => now()->subDays(3)->toDateString(), 'end_date' => now()->subDays(3)->toDateString()])->assertOk()->json();
        $this->assertSame(2, $result['summary']['total_count']);
        $this->assertSame(1, $result['matches']['total_count']);
        $this->assertSame($past->id, $result['rows'][0]['id']);
        $this->queue(['start_date' => '2026-12-10', 'end_date' => '2026-12-01'])->assertUnprocessable();
    }

    public function test_search_is_outlet_scoped_and_does_not_probe_masked_contacts(): void
    {
        $here = Outlet::factory()->create();
        $elsewhere = Outlet::factory()->create();
        $this->actor('restricted_queue', 'own', $here);
        $mine = Order::factory()->create([
            'order_number' => 'PENDING-FIND-MINE', 'status' => 'pending', 'payment_status' => 'pending', 'outlet_id' => $here->id,
            'customer_first_name' => 'hidden@example.test', 'customer_email' => 'hidden@example.test', 'customer_phone' => '0712345678',
        ]);
        Order::factory()->create([
            'order_number' => 'PENDING-FIND-OTHER', 'status' => 'pending', 'payment_status' => 'pending', 'outlet_id' => $elsewhere->id,
        ]);

        $matching = $this->queue(['search' => 'PENDING-FIND'])->assertOk()->json();
        $this->assertSame(1, $matching['summary']['total_count']);
        $this->assertSame([$mine->id], array_column($matching['rows'], 'id'));
        foreach (['hidden@example.test', 'hidden', '0712345678', '2345'] as $term) {
            $this->queue(['search' => $term])->assertOk()->assertJsonPath('matches.total_count', 0);
        }
    }
}
