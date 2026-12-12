<?php

namespace Tests\Feature;

use App\Models\Customer;
use App\Models\Order;
use App\Services\Neema\NeemaEventEmitter;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Queue\WorkerOptions;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

/**
 * What the hub tells Neema about an order — a path that had ZERO test
 * coverage, which is why two whole classes of silence went unnoticed:
 *
 *  1. `confirmed` had no arm on the observer. Confirmation is the moment an
 *     order becomes income, and in 30 days production emitted order.paid,
 *     order.production_started and order.delivered — never a confirmation. So
 *     Neema could not show a confirmed order as confirmed, because nothing
 *     ever told her.
 *
 *  2. Every real fulfilment write used DB::table()->update(), which fires no
 *     model events. Shipping, delivering and settling a held payment emitted
 *     nothing at all.
 */
class NeemaOrderEventsTest extends TestCase
{
    use RefreshDatabase;

    private array $responseStatuses = [];

    protected function setUp(): void
    {
        parent::setUp();
        config(['services.neema.events_secret' => 'test-secret',
                'services.neema.url'           => 'https://neema.test']);
        Http::fake(fn () => Http::response(['ok' => true], array_shift($this->responseStatuses) ?? 200));
    }

    private function order(array $attrs = []): Order
    {
        return Order::factory()->create($attrs + [
            'status' => 'pending', 'payment_status' => 'pending',
            'currency_code' => 'KES', 'total_amount' => 5000,
        ]);
    }

    private function work(): void
    {
        $ready = DB::table('jobs')->where('queue', NeemaEventEmitter::QUEUE)
            ->whereNull('reserved_at')->where('available_at', '<=', now()->timestamp)->count();
        $worker = app('queue.worker');
        for ($processed = 0; $processed < $ready; $processed++) {
            $worker->runNextJob('database', NeemaEventEmitter::QUEUE, new WorkerOptions(sleep: 0));
        }
    }

    /** @return array<int,array> every event payload the hub sent */
    private function sent(): array
    {
        $this->work();
        $out = [];
        foreach (Http::recorded() as [$request, $_response]) {
            if (str_contains($request->url(), '/api/hub/events')) {
                $out[] = json_decode($request->body(), true);
            }
        }
        return $out;
    }

    private function types(): array
    {
        return array_column($this->sent(), 'type');
    }

    public function test_confirming_an_order_announces_it(): void
    {
        $order = $this->order();

        $order->update(['status' => 'confirmed']);

        $this->assertContains('order.confirmed', $this->types(),
            'confirmation is when an order becomes income — Neema must hear it');
    }

    public function test_the_payload_carries_enough_state_to_mirror(): void
    {
        $order = $this->order();
        $order->update(['status' => 'confirmed']);

        $event = collect($this->sent())->firstWhere('type', 'order.confirmed');

        // Without these, Neema can only use an event she can match to a
        // conversation — and 23 of 27 order.paid events in a month were
        // dropped as 'no_conversation'.
        $this->assertSame($order->id, $event['hub_order_id']);
        $this->assertSame('confirmed', $event['status']);
        $this->assertSame('pending', $event['payment_status']);
        $this->assertStringContainsString("/order/{$order->public_token}", $event['public_url']);
    }

    public function test_delivering_an_order_announces_it(): void
    {
        $order = $this->order(['status' => 'shipped']);

        $order->update(['status' => 'delivered']);

        $this->assertContains('order.delivered', $this->types());
    }

    public function test_cancelling_an_order_announces_it(): void
    {
        $order = $this->order();

        $order->update(['status' => 'cancelled']);

        $this->assertContains('order.cancelled', $this->types());
    }

    public function test_a_raw_db_update_is_the_bug_this_suite_exists_for(): void
    {
        // Pins the REASON the shipment writes were converted to Eloquent: a raw
        // update changes the row and announces nothing. If someone reintroduces
        // DB::table()->update() for a status, this test documents the cost.
        $order = $this->order();

        \Illuminate\Support\Facades\DB::table('orders')
            ->where('id', $order->id)->update(['status' => 'confirmed']);

        $this->assertNotContains('order.confirmed', $this->types(),
            'a raw update fires no model events — which is exactly why the '
            . 'fulfilment writes now use Eloquent');
    }

    public function test_the_emitter_is_inert_without_a_secret(): void
    {
        config(['services.neema.events_secret' => '']);
        $order = $this->order();

        $order->update(['status' => 'confirmed']);

        $this->assertSame([], $this->sent());
    }

    public function test_an_unreachable_neema_never_breaks_an_order_save(): void
    {
        $this->responseStatuses = [503, 200];
        $order = $this->order();
        $order->update(['status' => 'confirmed']);

        Http::assertNothingSent();
        $this->assertSame('confirmed', $order->fresh()->status);
        $this->work();
        $this->assertSame(503, Http::recorded()->sole()[1]->status());
        $job = DB::table('jobs')->where('queue', NeemaEventEmitter::QUEUE)->sole();
        $this->assertSame(1, (int) $job->attempts);
        DB::table('jobs')->where('id', $job->id)->update(['available_at' => now()->subSecond()->timestamp]);
        $sent = $this->sent();
        $this->assertCount(2, $sent);
        $this->assertSame($sent[0], $sent[1]);
        $this->assertDatabaseMissing('jobs', ['queue' => NeemaEventEmitter::QUEUE]);
    }

    public function test_order_events_roll_back_with_the_order(): void
    {
        DB::beginTransaction();
        $this->order()->update(['status' => 'confirmed']);
        $this->assertDatabaseHas('jobs', ['queue' => NeemaEventEmitter::QUEUE]);
        DB::rollBack();

        $this->assertSame([], $this->sent());
    }

    public function test_partial_and_full_payment_transitions_keep_their_own_snapshots(): void
    {
        $customer = Customer::create(['first_name' => 'Buyer', 'last_name' => 'Test', 'phone' => '0712000111']);
        $order = $this->order(['customer_id' => $customer->id, 'customer_phone' => null]);

        $order->payments()->create(['payment_method' => 'cash', 'status' => 'paid',
            'currency_code' => 'KES', 'amount' => 1500]);
        $order->syncPaymentStatus();
        $order->payments()->create(['payment_method' => 'cash', 'status' => 'paid',
            'currency_code' => 'KES', 'amount' => 3500]);
        $order->syncPaymentStatus();
        $order->update(['status' => 'processing']);
        $order->shipments()->create(['tracking_number' => 'TRACK-100']);
        $order->update(['status' => 'shipped']);

        $this->assertDatabaseCount('jobs', 4);
        $events = collect($this->sent());
        $this->assertCount(4, $events);
        $partial = $events->firstWhere('type', 'payment.partial');
        $paid = $events->firstWhere('type', 'order.paid');
        $shipped = $events->firstWhere('type', 'order.shipped');
        $this->assertEquals($customer->id, $shipped['hub_customer_id']);
        $this->assertSame('partial', $partial['payment_status']);
        $this->assertEquals(1500, $partial['amount']);
        $this->assertSame('paid', $paid['payment_status']);
        $this->assertSame("hub:{$order->id}:order.paid", $paid['id']);
        $this->assertEquals(5000, $paid['amount']);
        $this->assertSame($customer->phone, $paid['customer_phone']);
        $this->assertSame('TRACK-100', $shipped['tracking']['number']);
        $this->assertNotEmpty($shipped['occurred_at']);

        foreach (Http::recorded() as [$request]) {
            $this->assertTrue($request->hasHeader(
                'X-Hub-Events-Signature', 'sha256=' . hash_hmac('sha256', $request->body(), 'test-secret')
            ));
        }
    }

    public function test_marking_an_order_shipped_persists_and_sends_the_tracking_number(): void
    {
        Artisan::call('permission:sync');
        $user = \App\Models\User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $user->assignRole(\Spatie\Permission\Models\Role::findByName('super_admin', 'sanctum'));
        \Laravel\Sanctum\Sanctum::actingAs($user);

        $order = $this->order(['status' => 'confirmed', 'payment_status' => 'paid']);
        $order->payments()->create(['payment_method' => 'cash', 'status' => 'paid',
            'currency_code' => 'KES', 'amount' => 5000]);

        $this->putJson("/api/v1/admin/orders/{$order->id}/status", [
            'status' => 'shipped', 'tracking_number' => 'TRACK-200',
        ])->assertOk();
        $this->assertDatabaseHas('order_shipments', ['order_id' => $order->id, 'tracking_number' => 'TRACK-200']);
        $event = collect($this->sent())->firstWhere('type', 'order.shipped');
        $this->assertSame('TRACK-200', $event['tracking']['number']);
    }
}
