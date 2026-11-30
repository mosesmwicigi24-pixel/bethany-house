<?php

namespace Tests\Feature;

use App\Models\GoodsReceivedNote;
use App\Models\InventoryItem;
use App\Models\Outlet;
use App\Models\Product;
use App\Models\PurchaseOrder;
use App\Models\PurchaseOrderItem;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * Several purchase orders received in one go (owner, 2026-11-30).
 *
 * Each order goes through the single-order receive, so the figures here are
 * stated independently: what was ordered is what lands in stock, once, at the
 * place chosen, with one GRN per order.
 */
class PurchaseOrderBulkReceiveTest extends TestCase
{
    use RefreshDatabase;

    private Outlet $outlet;
    private Product $product;
    private int $supplierId;
    private int $seq = 0;

    protected function setUp(): void
    {
        parent::setUp();
        Notification::fake();
        $this->outlet     = Outlet::factory()->create();
        $this->product    = Product::factory()->create();
        $this->supplierId = DB::table('suppliers')->insertGetId([
            'code' => 'SUP-1', 'name' => 'Acme Wholesale',
            'is_active' => true, 'created_at' => now(), 'updated_at' => now(),
        ]);
    }

    private function receiver(): User
    {
        $user = User::factory()->create();
        foreach (['procurement.view', 'procurement.receive'] as $p) {
            $user->givePermissionTo(Permission::findOrCreate($p, 'sanctum'));
        }
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);

        return $user;
    }

    private function owner(): User
    {
        Role::findOrCreate('super_admin', 'sanctum');
        $user = User::factory()->create();
        $user->assignRole('super_admin');
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);

        return $user;
    }

    private function po(int $qty, string $status = 'approved', string $orderDate = '2026-11-18', int $alreadyReceived = 0): PurchaseOrder
    {
        $this->seq++;
        $po = PurchaseOrder::create([
            'po_number' => "PO-TEST-{$this->seq}", 'supplier_id' => $this->supplierId,
            'outlet_id' => $this->outlet->id, 'order_date' => $orderDate, 'status' => $status,
            'currency_code' => 'KES', 'subtotal' => 200 * $qty, 'total_amount' => 200 * $qty,
        ]);
        PurchaseOrderItem::create([
            'purchase_order_id' => $po->id, 'item_type' => 'product', 'product_id' => $this->product->id,
            'description' => 'Bought-in item', 'quantity' => $qty, 'quantity_received' => $alreadyReceived,
            'unit_price' => 200, 'total_price' => 200 * $qty,
        ]);

        return $po;
    }

    private function bulk(array $ids, array $extra = [])
    {
        return $this->postJson('/api/v1/admin/purchase-orders/receive/bulk', $extra + [
            'purchase_order_ids' => $ids, 'location_type' => 'outlet', 'outlet_id' => $this->outlet->id,
        ]);
    }

    private function onHand(): int
    {
        return (int) InventoryItem::where('product_id', $this->product->id)
            ->where('outlet_id', $this->outlet->id)->sum('quantity_on_hand');
    }

    public function test_several_orders_are_received_in_full_into_the_chosen_outlet(): void
    {
        $this->receiver();
        $a = $this->po(5);
        $b = $this->po(3);

        $res = $this->bulk([$a->id, $b->id])->assertOk();

        $this->assertCount(2, $res->json('received'));
        $this->assertSame([], $res->json('skipped'));
        $this->assertSame(8, $this->onHand(), '5 + 3 ordered, 8 in stock');
        $this->assertSame('received', $a->fresh()->status);
        $this->assertSame('received', $b->fresh()->status);
        // One GRN per order, at the outlet, dated today.
        $this->assertSame(2, GoodsReceivedNote::count());
        $this->assertSame(1, GoodsReceivedNote::where('purchase_order_id', $a->id)->count());
        $grn = GoodsReceivedNote::where('purchase_order_id', $a->id)->first();
        $this->assertSame($this->outlet->id, (int) $grn->outlet_id);
        $this->assertSame(now()->toDateString(), $grn->received_date->toDateString());
    }

    public function test_pressing_it_twice_receives_nothing_twice(): void
    {
        $this->receiver();
        $a = $this->po(5);

        $this->bulk([$a->id])->assertOk();
        $again = $this->bulk([$a->id])->assertOk();

        $this->assertSame([], $again->json('received'));
        $this->assertCount(1, $again->json('skipped'));
        $this->assertSame(5, $this->onHand());
        $this->assertSame(1, GoodsReceivedNote::count());
    }

    public function test_only_what_is_left_is_received_on_a_part_received_order(): void
    {
        $this->receiver();
        $a = $this->po(5, 'partially_received', '2026-11-18', 2);

        $this->bulk([$a->id])->assertOk();

        $this->assertSame(3, $this->onHand(), 'the 3 still outstanding, not all 5');
        $this->assertSame('received', $a->fresh()->status);
    }

    public function test_an_order_that_cannot_be_received_is_reported_and_the_rest_still_go(): void
    {
        $this->receiver();
        $good      = $this->po(4);
        $draft     = $this->po(9, 'draft');
        $cancelled = $this->po(9, 'cancelled');

        $res = $this->bulk([$draft->id, $good->id, $cancelled->id, 999999])->assertOk();

        $this->assertSame([$good->id], array_column($res->json('received'), 'id'));
        $this->assertCount(3, $res->json('skipped'));
        $this->assertSame(4, $this->onHand(), 'nothing from the draft or the cancelled order');
        $this->assertSame('draft', $draft->fresh()->status);
        $this->assertSame('cancelled', $cancelled->fresh()->status);
    }

    public function test_the_owner_may_date_each_receipt_on_its_orders_own_date(): void
    {
        $this->owner();
        $a = $this->po(2, 'approved', '2026-11-18');
        $b = $this->po(2, 'approved', '2026-11-23');

        $this->bulk([$a->id, $b->id], ['date_mode' => 'order_date'])->assertOk();

        $this->assertSame('2026-11-18', GoodsReceivedNote::where('purchase_order_id', $a->id)->first()->received_date->toDateString());
        $this->assertSame('2026-11-23', GoodsReceivedNote::where('purchase_order_id', $b->id)->first()->received_date->toDateString());
        $this->assertSame(4, $this->onHand());
    }

    public function test_backdating_is_not_for_anyone_else_and_a_single_receipt_cannot_be_backdated(): void
    {
        $this->receiver();
        $a = $this->po(2, 'approved', '2026-11-18');

        $this->bulk([$a->id], ['date_mode' => 'order_date'])->assertStatus(403);
        $this->assertSame(0, $this->onHand());

        // The single-order endpoint takes no date at all.
        $this->postJson("/api/v1/admin/purchase-orders/{$a->id}/receive", [
            'location_type' => 'outlet', 'outlet_id' => $this->outlet->id, 'received_date' => '2026-01-01',
            'items' => [['po_item_id' => $a->items()->first()->id, 'quantity_received' => 2]],
        ])->assertOk();
        $this->assertSame(now()->toDateString(), GoodsReceivedNote::first()->received_date->toDateString());
    }

    public function test_it_needs_the_receive_permission_and_an_outlet_when_one_is_asked_for(): void
    {
        $a = $this->po(2);

        $viewer = User::factory()->create();
        $viewer->givePermissionTo(Permission::findOrCreate('procurement.view', 'sanctum'));
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($viewer);
        $this->bulk([$a->id])->assertStatus(403);

        $this->receiver();
        $this->postJson('/api/v1/admin/purchase-orders/receive/bulk', [
            'purchase_order_ids' => [$a->id], 'location_type' => 'outlet',
        ])->assertStatus(422);
        $this->assertSame(0, $this->onHand());
    }
}
