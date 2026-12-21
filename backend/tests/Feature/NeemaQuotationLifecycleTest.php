<?php

namespace Tests\Feature;

use App\Jobs\DeliverNeemaEvent;
use App\Models\Customer;
use App\Models\DocumentRevision;
use App\Models\InventoryItem;
use App\Models\Order;
use App\Models\Outlet;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\Quotation;
use App\Models\SalesDocument;
use App\Models\User;
use App\Services\CurrencyPricing;
use App\Services\ReceiptService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class NeemaQuotationLifecycleTest extends TestCase
{
    use RefreshDatabase;

    private array $identity;
    private array $offer;
    private string $quotePath;
    private User $staff;

    protected function setUp(): void
    {
        parent::setUp();
        CurrencyPricing::forget();
        Artisan::call('permission:sync');
        $this->staff = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $this->staff->givePermissionTo(['quotations.view', 'quotations.neema_manage', 'quotations.neema_accept', 'orders.view']);
        Sanctum::actingAs($this->staff);
        $customer = Customer::create(['first_name' => 'Fictional', 'last_name' => 'Customer', 'phone' => '+254712000111']);
        $this->identity = ['person_id' => (string) Str::uuid(), 'conversation_id' => (string) Str::uuid(), 'phone' => '+254712000111'];
        DB::table('neema_contact_links')->insert([
            'person_id' => $this->identity['person_id'],
            'customer_id' => $customer->id, 'link_method' => 'matched', 'linked_at' => now(),
        ]);
        DB::table('currencies')->updateOrInsert(['code' => 'KES'], [
            'name' => 'Kenyan Shilling', 'symbol' => 'KES', 'exchange_rate' => 1,
            'is_base' => true, 'is_active' => true, 'created_at' => now(), 'updated_at' => now(),
        ]);
        $outlet = Outlet::factory()->create();
        foreach (['FIXTURE-TRAY' => 200, 'FIXTURE-CUP' => 50, 'FIXTURE-KETTLE' => 670] as $sku => $price) {
            $product = Product::factory()->create(['sku' => $sku, 'status' => Product::STATUS_ACTIVE,
                'published_at' => now()->subDay(), 'product_type' => 'simple']);
            ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => $price]);
            InventoryItem::create(['product_id' => $product->id, 'outlet_id' => $outlet->id,
                'quantity_on_hand' => 20, 'quantity_reserved' => 0, 'reorder_point' => 0]);
        }
        $this->offer = $this->identity + [
            'outlet_id' => $outlet->id, 'currency' => 'KES', 'fulfillment' => 'collection', 'issue' => true,
            'items' => [['sku' => 'FIXTURE-TRAY', 'quantity' => 2], ['sku' => 'FIXTURE-CUP', 'quantity' => 4]],
        ];
        $this->quotePath = '/api/v1/admin/neema/quotations/' . Str::uuid();
    }

    public function test_reprice_revision_and_acceptance_preserve_document_lineage(): void
    {
        $original = $this->putJson($this->quotePath, $this->offer)->assertOk()->json();
        $this->putJson($this->quotePath, $this->offer)->assertExactJson($original);
        $quote = Quotation::findOrFail($original['quotation_id']);
        $this->assertSame('200.00', $quote->items()->where('sku', 'FIXTURE-TRAY')->value('unit_price'));
        $this->assertSame(0, Order::count());

        $changes = array_replace($this->offer, ['expected_revision' => $original['revision'], 'items' => [
            ['sku' => 'FIXTURE-TRAY', 'quantity' => 3], ['sku' => 'FIXTURE-KETTLE', 'quantity' => 1],
        ]]);
        $revised = $this->putJson($this->quotePath, $changes)->assertOk()->json();
        $this->putJson($this->quotePath, $changes)->assertExactJson($revised);
        $this->assertEqualsCanonicalizing(['FIXTURE-TRAY', 'FIXTURE-KETTLE'], $quote->items()->pluck('sku')->all());
        $this->assertSame(3, (int) $quote->items()->where('sku', 'FIXTURE-TRAY')->value('quantity'));
        $this->assertSame(1, DocumentRevision::where('document_type', DocumentRevision::QUOTATION)->count());
        $this->postJson($this->quotePath . '/accept', $this->identity + ['expected_revision' => $original['revision']])
            ->assertConflict();
        $this->postJson('/api/v1/quote/' . $revised['quote_token'] . '/accept', ['expected_revision' => $original['revision']])
            ->assertConflict();
        $this->assertSame(0, Order::count());

        $accepted = $this->postJson($this->quotePath . '/accept',
            $this->identity + ['expected_revision' => $revised['revision']])->assertOk()->json();
        $this->postJson($this->quotePath . '/accept',
            $this->identity + ['expected_revision' => $revised['revision']])->assertExactJson($accepted);
        $this->assertSame(1, Order::count());
        $this->assertSame(1, SalesDocument::where('type', SalesDocument::INVOICE)->count());
        $this->assertSame([], $accepted['receipt_numbers']);

        Queue::fake([DeliverNeemaEvent::class]);
        config(['services.neema.url' => 'https://neema.example.invalid', 'services.neema.events_secret' => 'fictional-local']);
        $order = $quote->fresh()->convertedOrder;
        $part = round((float) $order->total_amount / 2, 2);
        foreach ([$part, (float) $order->total_amount - $part] as $index => $amount) {
            $payment = $order->payments()->create([
                'payment_number' => 'FIXTURE-QUOTE-PAY-' . $index,
                'payment_method' => 'cash', 'currency_code' => 'KES', 'amount' => $amount, 'status' => 'paid',
            ]);
            // Paystack commits the order before creating the receipt, so an
            // after-commit invoice refresh can mark it paid first.
            if ($index === 1) {
                \App\Services\Documents\SalesDocumentRevisions::refreshInvoice($order->fresh());
            }
            $receipt = ReceiptService::onPaymentSettled($order->fresh(), $payment);
            $this->assertNotNull($receipt);
            $state = $this->postJson($this->quotePath . '/state', $this->identity)->assertOk()->json();
            $this->assertContains($receipt->number, $state['receipt_numbers']);
            $this->assertSame($index === 0 ? 'issued' : 'paid', $state['invoice_status']);
            if ($index === 0) {
                Queue::assertNotPushed(DeliverNeemaEvent::class);
            } else {
                Queue::assertPushed(DeliverNeemaEvent::class, function (DeliverNeemaEvent $job) use ($receipt, $accepted) {
                    return $job->event['receipt_number'] === $receipt->number
                        && $job->event['invoice_number'] === $accepted['invoice_number']
                        && $job->event['quotation_conversation_id'] === $this->identity['conversation_id'];
                });
                ReceiptService::onPaymentSettled($order->fresh(), $payment);
                Queue::assertPushed(DeliverNeemaEvent::class, 1);
            }
        }
    }

    public function test_draft_version_binding_and_permissions_fail_closed(): void
    {
        $draft = array_replace($this->offer, ['issue' => false]);
        $first = $this->putJson($this->quotePath, $draft)->assertOk()->assertJsonPath('status', 'draft')->json();
        $this->putJson($this->quotePath, $draft)->assertExactJson($first);
        $this->putJson($this->quotePath, $this->offer + ['expected_draft_version' => 2])->assertConflict();
        $this->postJson($this->quotePath . '/state', array_replace($this->identity, ['conversation_id' => (string) Str::uuid()]))
            ->assertNotFound();
        $issued = $this->putJson($this->quotePath, $this->offer + ['expected_draft_version' => 1])->assertOk()->json();
        $this->staff->revokePermissionTo('quotations.neema_accept');
        Sanctum::actingAs($this->staff->fresh());
        $this->postJson($this->quotePath . '/accept', $this->identity + ['expected_revision' => $issued['revision']])
            ->assertForbidden();

        Customer::create(['first_name' => 'Ambiguous', 'phone' => '+254712000111']);
        $this->postJson($this->quotePath . '/state', $this->identity)->assertConflict();
        $this->assertSame(0, Order::count());
    }
}
