<?php

namespace Tests\Feature;

use App\Models\DownloadRequest;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\Outlet;
use App\Models\Payment;
use App\Models\SalesDocument;
use App\Models\User;
use Dompdf\Canvas;
use Dompdf\FrameDecorator\Text;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Storage;
use Laravel\Sanctum\Sanctum;
use PHPUnit\Framework\Attributes\DataProvider;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

/**
 * One receipt for a whole order (owner, 2026-10-15): "When you share, export
 * it as PDF." Items, every SETTLED payment (paid, net of refunds — the money
 * truth of Order::totalPaid), and the balance due or PAID IN FULL. The PDF
 * must say what the order screen says.
 */
class OrderReceiptPdfTest extends TestCase
{
    use RefreshDatabase;

    private Outlet $shop;

    protected function setUp(): void
    {
        parent::setUp();
        Artisan::call('permission:sync');
        Storage::fake('local');
        $this->shop = Outlet::factory()->create(['name' => 'Sonalux Store Nairobi']);
    }

    private function person(string $role): User
    {
        $u = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $u->assignRole(Role::findByName($role, 'sanctum'));
        $u->outlets()->attach($this->shop->id, ['is_primary' => true]);
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($u->fresh());

        return $u->fresh();
    }

    private function order(float $total, ?User $by = null): Order
    {
        return Order::factory()->create([
            'order_type' => 'pos', 'outlet_id' => $this->shop->id, 'created_by' => $by?->id,
            'customer_first_name' => 'Bishop', 'customer_last_name' => 'Gitahi',
            'status' => 'processing', 'payment_status' => 'partial', 'currency_code' => 'KES',
            'subtotal' => $total, 'total_amount' => $total, 'discount_amount' => 0, 'tax_amount' => 0, 'shipping_amount' => 0,
        ]);
    }

    private function pay(Order $o, float $amount, string $status = 'paid', float $refunded = 0, string $method = 'cash'): void
    {
        Payment::factory()->create([
            'order_id' => $o->id, 'amount' => $amount, 'refund_amount' => $refunded, 'status' => $status,
            'payment_method' => $method, 'currency_code' => 'KES', 'paid_at' => now(),
        ]);
    }

    /** What the receipt says: its figures, and the page they are drawn into. */
    private function receipt(Order $o): array
    {
        $data = \App\Http\Controllers\Api\DocumentPdfController::orderReceiptData($o->fresh());

        return [$data, \App\Services\PdfService::orderReceipt($data)];
    }

    public function test_a_part_paid_receipt_counts_only_settled_money_net_of_refunds(): void
    {
        $this->person('admin');
        $o = $this->order(50_000);
        $this->pay($o, 5_000);                                   // settled
        $this->pay($o, 2_000, 'paid', 500, 'mpesa');             // settled, 500 refunded
        $this->pay($o, 10_000, 'pending', 0, 'bank_transfer');   // awaiting approval: not money yet
        $this->pay($o, 3_000, 'failed');                         // never money

        // Independent arithmetic: paid 5,000 + (2,000 − 500) = 6,500; due 50,000 − 6,500 = 43,500.
        [$data, $html] = $this->receipt($o);
        $this->assertSame(6_500.0, (float) $data['total_paid']);
        $this->assertSame(43_500.0, (float) $data['balance_due']);
        $this->assertCount(2, $data['settled_payments'], 'only settled payments are listed');
        // The screen's own figures (OrderController / Order::outstandingBalance) agree.
        $this->assertEquals($o->fresh()->outstandingBalance(), $data['balance_due']);

        $this->assertStringContainsString('KES 43,500', $html, 'balance due');
        $this->assertStringContainsString('KES 6,500', $html, 'total paid');
        $this->assertStringContainsString('Refund', $html, 'the refund is shown, not hidden');
        $this->assertStringNotContainsString('KES 10,000', $html, 'a payment awaiting approval is not money received');
        $this->assertStringNotContainsString('KES 3,000', $html, 'a failed payment is not money received');
        $this->assertStringNotContainsString('PAID IN FULL', $html);
        $this->assertStringContainsString('Bishop Gitahi', $html);

        // And the endpoint turns it into a real PDF file.
        $res = $this->get("/api/v1/admin/pdf/orders/{$o->id}/receipt")->assertOk();
        $this->assertSame('application/pdf', $res->headers->get('Content-Type'));
        $this->assertStringStartsWith('%PDF', (string) $res->getContent());
        $this->assertStringContainsString("Receipt-{$o->order_number}.pdf", (string) $res->headers->get('Content-Disposition'));
    }

    public function test_order_receipt_carries_the_electronic_issuer_and_a_single_reference(): void
    {
        $this->person('admin');
        $o = $this->order(50_000);
        $this->pay($o, 5_000);
        [, $html] = $this->receipt($o);

        $body = strstr($html, '<body>');
        $this->assertSame(1, substr_count($body, $o->order_number));
        $this->assertStringContainsString('Electronically issued', $body);
        $this->assertStringNotContainsString('Received by (name &amp; signature)', $body);
        foreach (\App\Support\CustomerTerms::receipt() as $term) {
            $this->assertStringNotContainsString(htmlspecialchars($term), $body);
        }
    }

    public function test_invoices_and_quotations_carry_the_14_day_repair_rule(): void
    {
        // Owner, 2026-11-19: the repair term prints on quotations and invoices too.
        $rule = 'within 14 days of receiving the item, subject to assessment. None are accepted after 14 days.';
        $this->person('admin');
        [, $invoice] = $this->invoice($this->order(9_000));
        $this->assertStringContainsString('Standard terms', $invoice);
        $this->assertStringContainsString($rule, $invoice);

        $quotation = \App\Services\PdfService::quotation(['quotation_number' => 'QUO-1', 'status' => 'sent', 'items' => [], 'currency_code' => 'KES']);
        $this->assertStringContainsString('Standard terms', $quotation);
        $this->assertStringContainsString($rule, $quotation);
    }

    public function test_a_settled_order_says_paid_in_full(): void
    {
        $this->person('admin');
        $o = $this->order(12_000);
        $this->pay($o, 8_000);
        $this->pay($o, 4_000, 'paid', 0, 'mpesa');

        [$data, $html] = $this->receipt($o);
        $this->assertSame(0.0, (float) $data['balance_due']);
        $this->assertStringContainsString('PAID IN FULL', $html);
        $this->assertStringNotContainsString('Balance Due', $html);
    }

    /** What the invoice says: its figures, and the page they are drawn into. */
    private function invoice(Order $o): array
    {
        $data = \App\Http\Controllers\Api\DocumentPdfController::orderData($o->fresh(), true);

        return [$data, \App\Services\PdfService::order($data, true)];
    }

    public function test_an_unpaid_invoice_asks_for_the_amount_due_and_lists_no_unsettled_money(): void
    {
        $this->person('admin');
        $o = $this->order(9_000);
        $this->pay($o, 9_000, 'pending', 0, 'bank_transfer');   // awaiting approval: not received
        $this->pay($o, 4_000, 'failed');

        [$data, $html] = $this->invoice($o);
        $this->assertSame(0.0, (float) $data['total_paid']);
        $this->assertSame(9_000.0, (float) $data['balance_due']);
        $this->assertStringContainsString('Amount Due', $html);
        $this->assertStringContainsString('Please pay the amount due', $html);
        $this->assertStringContainsString($o->order_number, $html);
        $this->assertStringContainsString('No payment received yet.', $html);
        $this->assertStringNotContainsString('KES 4,000', $html, 'a failed payment is not listed as received');
        $this->assertStringContainsString('Invoice', $html);
    }

    public function test_the_invoice_and_the_receipt_agree_on_a_part_paid_order(): void
    {
        $this->person('admin');
        $o = $this->order(20_000);
        $this->pay($o, 6_000);
        $this->pay($o, 1_000, 'paid', 250, 'mpesa');
        $this->pay($o, 5_000, 'pending', 0, 'bank_transfer');

        // Independent arithmetic: 6,000 + (1,000 − 250) = 6,750 paid; 13,250 due.
        [$inv, $invHtml] = $this->invoice($o);
        [$rec, $recHtml] = $this->receipt($o);
        foreach ([[$inv, $invHtml], [$rec, $recHtml]] as [$data, $html]) {
            $this->assertSame(6_750.0, (float) $data['total_paid']);
            $this->assertSame(13_250.0, (float) $data['balance_due']);
            $this->assertStringContainsString('KES 13,250', $html);
            $this->assertStringNotContainsString('KES 5,000', $html, 'pending money is not received');
        }
    }

    public function test_the_invoice_endpoint_still_answers_a_pdf(): void
    {
        $this->person('admin');
        $o = $this->order(3_000);

        $res = $this->get("/api/v1/admin/pdf/orders/{$o->id}/invoice")->assertOk();
        $this->assertStringStartsWith('%PDF', (string) $res->getContent());
        $this->get("/api/v1/admin/pdf/orders/{$o->id}")->assertOk();   // the internal Sales Order PDF too
    }

    /** Capture the text Dompdf rendered on each page of the actual download. */
    private function pdfPages(string $url): array
    {
        $pages = [];
        $dompdf = $this->app->make('dompdf');
        $dompdf->setCallbacks([[
            'event' => 'end_frame',
            'f' => function ($frame, Canvas $canvas) use (&$pages): void {
                if ($frame instanceof Text && trim($frame->get_text()) !== '') {
                    $pages[$canvas->get_page_number()][] = trim($frame->get_text());
                }
            },
        ]]);
        $this->app->instance('dompdf', $dompdf);

        $response = $this->get($url)->assertOk();
        $this->assertStringStartsWith('%PDF', (string) $response->getContent());

        return array_map(fn (array $text) => implode(' ', $text), $pages);
    }

    public function test_a_void_payment_receipt_pdf_cannot_reprint_as_paid(): void
    {
        $owner = $this->person('super_admin');
        $order = $this->order(1200, $owner);
        $receipt = SalesDocument::create([
            'type' => SalesDocument::RECEIPT, 'number' => 'RCP-VOID-TEST', 'status' => 'void',
            'documentable_type' => Order::class, 'documentable_id' => $order->id,
            'amount' => 1200, 'currency_code' => 'KES', 'issued_at' => now(),
            'snapshot' => [
                'receipt_number' => 'RCP-VOID-TEST', 'order_number' => $order->order_number,
                'issued_at' => now()->toIso8601String(), 'fully_paid' => true,
                'invoice_total' => 1200, 'paid_to_date' => 1200, 'balance_due' => 0,
                'payment' => ['method' => 'cash', 'amount' => 1200],
                'void' => ['reason' => 'Private audit note', 'at' => now()->toIso8601String()],
            ],
        ]);

        $text = implode(' ', $this->pdfPages("/api/v1/admin/pdf/receipts/{$receipt->id}"));
        $this->assertStringContainsString('VOID For reference only', $text);
        $this->assertStringContainsString('ORIGINAL PAYMENT RECORD', $text);
        $this->assertStringNotContainsString('PAID IN FULL', $text);
        $this->assertStringNotContainsString('Private audit note', $text);
    }

    public static function invoicePaymentStates(): array
    {
        return [
            'unpaid' => [20_000, 'KES', 'pending', [], 'KES 20,000', 'KES 0', 'KES 20,000'],
            'awaiting approval' => [20_000, 'KES', 'pending', ['amount' => 5_000, 'status' => 'paid',
                'requires_approval' => true, 'approval_status' => 'pending_review'], 'KES 20,000', 'KES 0', 'KES 20,000'],
            'deposit' => [20_000, 'KES', 'pending', ['amount' => 5_000], 'KES 20,000', 'KES 5,000', 'KES 15,000'],
            'paid' => [20_000, 'KES', 'processing', ['amount' => 20_000], 'KES 20,000', 'KES 20,000', 'KES 0'],
            'partial refund' => [20_000, 'KES', 'processing', ['amount' => 20_000, 'refund_amount' => 1_750], 'KES 20,000', 'KES 18,250', 'KES 1,750'],
            'foreign payment' => [450, 'USD', 'processing', ['amount' => 405.77, 'currency_code' => 'ZAR',
                'order_amount' => 23.61, 'order_currency_code' => 'USD'], 'USD 450', 'USD 23.61', 'USD 426.39'],
            'zero invoice' => [0, 'KES', 'pending', [], 'KES 0', 'KES 0', 'KES 0'],
            'void invoice' => [20_000, 'KES', 'cancelled', [], 'KES 20,000', 'KES 0', '—'],
            'refunded order' => [20_000, 'KES', 'refunded', ['amount' => 20_000, 'refund_amount' => 20_000], 'KES 20,000', 'KES 0', '—'],
        ];
    }

    #[DataProvider('invoicePaymentStates')]
    public function test_invoice_amounts_are_rendered_on_page_one(
        float $total, string $currency, string $status, array $payment,
        string $invoiceTotal, string $paid, string $due,
    ): void {
        $this->person('admin');
        $order = $this->order($total);
        $order->update(['currency_code' => $currency, 'status' => $status]);
        if ($payment !== []) {
            Payment::factory()->create($payment + ['order_id' => $order->id, 'currency_code' => $currency]);
        }

        $pages = $this->pdfPages("/api/v1/admin/pdf/orders/{$order->id}/invoice");
        $this->assertStringContainsString("INVOICE TOTAL {$invoiceTotal} TOTAL PAID {$paid} AMOUNT DUE {$due}", strtoupper($pages[1]));
        $text = strtoupper(implode(' ', $pages));
        if ($due === '—') {
            $this->assertStringNotContainsString('PLEASE PAY THE AMOUNT DUE', $text);
            $this->assertStringNotContainsString('PAID IN FULL', $text);
        } elseif ($due === 'KES 0') {
            $this->assertStringContainsString('PAID IN FULL', $text);
        }
    }

    public function test_a_long_invoice_renders_its_summary_items_and_payments_across_pages(): void
    {
        $this->person('admin');
        $order = $this->order(40_000);
        for ($i = 1; $i <= 40; $i++) {
            OrderItem::create([
                'order_id' => $order->id, 'product_name' => sprintf('ITEM-%03d', $i) . ' ' . str_repeat('embroidered detail ', 12),
                'sku' => sprintf('SKU-%03d', $i), 'quantity' => 1, 'unit_price' => 1_000, 'total_price' => 1_000,
            ]);
        }
        for ($i = 1; $i <= 80; $i++) {
            Payment::factory()->create([
                'order_id' => $order->id, 'amount' => 125, 'provider_reference' => sprintf('REF-%03d', $i),
            ]);
        }

        $pages = $this->pdfPages("/api/v1/admin/pdf/orders/{$order->id}/invoice");
        $this->assertStringContainsString('INVOICE TOTAL KES 40,000 TOTAL PAID KES 10,000 AMOUNT DUE KES 30,000', strtoupper($pages[1]));
        $this->assertStringContainsString('ITEM-001', $pages[1]);
        $this->assertStringNotContainsString('ITEM-040', $pages[1]);
        $paymentPages = array_filter($pages, fn (string $page) => str_contains($page, 'REF-'));
        $this->assertGreaterThan(1, count($paymentPages));
        $text = implode(' ', $pages);
        for ($i = 1; $i <= 40; $i++) {
            $this->assertSame(1, substr_count($text, sprintf('ITEM-%03d', $i)), 'each item renders once');
        }
        for ($i = 1; $i <= 80; $i++) {
            $this->assertSame(1, substr_count($text, sprintf('REF-%03d', $i)), 'each payment renders once');
        }
        $this->assertStringContainsString('Repairs and alterations', $text);
    }

    public function test_nothing_paid_means_no_receipt_send_the_invoice(): void
    {
        $this->person('admin');
        $o = $this->order(9_000);
        $this->pay($o, 9_000, 'pending', 0, 'bank_transfer');

        $this->getJson("/api/v1/admin/pdf/orders/{$o->id}/receipt")->assertStatus(422);
        $this->get("/api/v1/admin/pdf/orders/{$o->id}/invoice")->assertOk();
    }

    public function test_the_receipt_has_the_order_pdfs_door(): void
    {
        // A cashier sees her own sales only (ViewerScope): another's receipt is not found.
        $mine  = $this->person('pos_clerk');
        $other = User::factory()->create();
        $own   = $this->order(1_000, $mine);
        $theirs = $this->order(1_000, $other);
        $this->pay($own, 1_000);
        $this->pay($theirs, 1_000);

        $this->get("/api/v1/admin/pdf/orders/{$own->id}/receipt")->assertOk();
        $this->getJson("/api/v1/admin/pdf/orders/{$theirs->id}/receipt")->assertNotFound();

        // No orders.view at all: refused.
        $this->person('tailor');
        $this->getJson("/api/v1/admin/pdf/orders/{$own->id}/receipt")->assertForbidden();
    }

    public function test_a_receipt_is_a_customer_document_never_held_for_approval(): void
    {
        Queue::fake();
        config(['audit.downloads.enforce' => true]);
        $clerk = $this->person('pos_clerk');
        $o = $this->order(2_000, $clerk);
        $this->pay($o, 2_000);

        $this->get("/api/v1/admin/pdf/orders/{$o->id}/receipt")->assertOk();

        // Recorded for the owner's morning digest like invoices and receipts.
        $this->assertSame('exempt', DownloadRequest::where('user_id', $clerk->id)->sole()->category);
    }

    // ── The receipt redesign (owner, 2026-11-05) ─────────────────────────────

    public function test_tax_included_in_prices_is_shown_as_included_never_as_an_added_line(): void
    {
        // The owner's WA-261027-QUAKB: USD 25 with 16% VAT inside the price.
        $this->person('admin');
        $o = $this->order(25);
        $o->update(['currency_code' => 'USD', 'tax_amount' => 3.45, 'prices_include_tax' => true]);
        Payment::factory()->create(['order_id' => $o->id, 'amount' => 25, 'currency_code' => 'USD', 'status' => 'paid', 'payment_method' => 'other', 'paid_at' => now()]);

        [, $html] = $this->receipt($o);
        $this->assertStringContainsString('Tax included</td><td class="s-v">USD 3.45', $html);
        $this->assertStringNotContainsString('<td class="s-k">Tax</td>', $html, 'no Tax line that looks added on');
        $this->assertStringContainsString('Discount offered</td><td class="s-v">USD 0', $html);
        $this->assertStringNotContainsString('Shipping', $html, 'zero shipping is not printed');
        $this->assertStringContainsString('PAID IN FULL</td><td class="s-v">USD 25', $html);
        $this->assertStringContainsString('>PAID<', $html);
    }

    public function test_tax_added_on_top_is_a_line_and_the_summary_adds_up(): void
    {
        $this->person('admin');
        // Independent arithmetic: 10,000 − 500 + 1,520 tax + 800 shipping = 11,820.
        $o = $this->order(11_820);
        $o->update(['subtotal' => 10_000, 'discount_amount' => 500, 'tax_amount' => 1_520, 'shipping_amount' => 800, 'prices_include_tax' => false]);
        $this->pay($o, 4_000);

        [$data, $html] = $this->receipt($o);
        $this->assertSame(7_820.0, (float) $data['balance_due']);
        foreach (['KES 10,000', '− KES 500', 'KES 1,520', 'KES 800', 'KES 11,820', 'KES 4,000', 'KES 7,820'] as $figure) {
            $this->assertStringContainsString(str_replace('−', '&minus;', $figure), $html, $figure);
        }
        $this->assertStringContainsString('<td class="s-k">Tax</td>', $html);
        $this->assertStringContainsString('PARTIALLY PAID', $html);
        $this->assertStringContainsString('Balance due', $html);
        $this->assertStringNotContainsString('PAID IN FULL', $html);
    }

    public function test_a_payment_in_another_currency_shows_what_arrived_and_what_it_counts_for(): void
    {
        $this->person('admin');
        $o = $this->order(450);
        $o->update(['currency_code' => 'USD']);
        Payment::factory()->create(['order_id' => $o->id, 'amount' => 405.77, 'currency_code' => 'ZAR', 'order_amount' => 23.61, 'order_currency_code' => 'USD',
            'status' => 'paid', 'payment_method' => 'mukuru', 'paid_at' => now()->subDay()]);
        Payment::factory()->create(['order_id' => $o->id, 'amount' => 426.39, 'currency_code' => 'USD', 'status' => 'paid', 'payment_method' => 'other', 'paid_at' => now()]);

        [$data, $html] = $this->receipt($o);
        $this->assertSame(450.0, (float) $data['total_paid']);   // 23.61 + 426.39
        $this->assertStringContainsString('ZAR 405.77', $html);
        $this->assertStringContainsString('counts USD 23.61', $html);
        $this->assertStringNotContainsString('USD 405.77', $html, 'rand is never printed as dollars');
        $this->assertStringContainsString('PAID IN FULL', $html);

        // The invoice lists the same payment the same way.
        [, $invHtml] = $this->invoice($o);
        $this->assertStringContainsString('ZAR 405.77', $invHtml);
        $this->assertStringNotContainsString('USD 405.77', $invHtml);
    }

    public function test_a_payment_awaiting_approval_is_neither_listed_nor_counted(): void
    {
        $this->person('admin');
        $o = $this->order(10_000);
        $this->pay($o, 3_000);
        Payment::factory()->create(['order_id' => $o->id, 'amount' => 6_500, 'currency_code' => 'KES', 'status' => 'paid', 'payment_method' => 'bank_transfer',
            'requires_approval' => true, 'approval_status' => 'pending_review', 'paid_at' => now()]);

        [$data, $html] = $this->receipt($o);
        $this->assertSame(3_000.0, (float) $data['total_paid']);
        $this->assertCount(1, $data['settled_payments'], 'the list holds exactly what Total Paid sums');
        $this->assertStringNotContainsString('KES 6,500', $html);
        $this->assertStringContainsString('KES 7,000', $html, 'balance due: 10,000 − 3,000');
        $this->assertStringNotContainsString('PAID IN FULL', $html);
    }

    public function test_many_long_items_still_make_a_valid_pdf_with_every_line(): void
    {
        $this->person('admin');
        $o = $this->order(0);
        $total = 0;
        for ($i = 1; $i <= 30; $i++) {
            \App\Models\OrderItem::forceCreate(['order_id' => $o->id, 'product_id' => \App\Models\Product::factory()->create()->id, 'product_name' => "Vestment {$i} — " . str_repeat('hand-embroidered gold thread detail, ', 4),
                'sku' => "VST-{$i}", 'quantity' => 1, 'unit_price' => 1_000, 'discount_amount' => 0, 'total_price' => 1_000]);
            $total += 1_000;
        }
        $o->update(['subtotal' => $total, 'total_amount' => $total]);
        $this->pay($o, $total);

        [, $html] = $this->receipt($o);
        $this->assertSame(30, substr_count($html, '<td class="c-desc">'));
        $res = $this->get("/api/v1/admin/pdf/orders/{$o->id}/receipt")->assertOk();
        $this->assertStringStartsWith('%PDF', (string) $res->getContent());
        $this->assertStringContainsString('KES 30,000', $html);
    }

    public function test_the_per_payment_receipt_prints_the_payment_in_its_own_currency(): void
    {
        $html = \App\Services\PdfService::receipt([
            'receipt_number' => 'RCT-1', 'order_number' => 'BH-1', 'issued_at' => now()->toIso8601String(), 'currency_code' => 'USD',
            'payment' => ['method' => 'mukuru', 'reference' => 'MK-1', 'amount' => 405.77, 'currency_code' => 'ZAR'],
            'invoice_total' => 450, 'paid_to_date' => 23.61, 'balance_due' => 426.39, 'fully_paid' => false,
        ]);
        $this->assertStringContainsString('ZAR 405.77', $html);
        $this->assertStringContainsString('USD 426.39', $html);
        $this->assertStringContainsString('PARTIALLY PAID', $html);
        $this->assertStringNotContainsString('PAID IN FULL', $html);
    }

    public function test_order_and_per_payment_receipts_preserve_their_document_details(): void
    {
        $this->person('admin');
        $this->freezeTime();
        $document = [
            'number' => 'ORDER-STYLE-1', 'revision' => 0, 'state' => 'partial', 'currency' => 'KES',
            'facts' => ['Order date' => '04 Dec 2026', 'Order no.' => 'ORDER-STYLE-1'],
            'customer' => 'A sample customer', 'contacts' => ['sample@example.test', '+254700123456'],
            'items' => [[
                'name' => 'A sample item', 'variant' => 'Cream', 'sku' => 'SKU-1', 'qty' => 2.0,
                'unit' => 450.0, 'line' => 900.0,
            ]],
            'payments' => [[
                'date' => '2026-12-04', 'method' => 'mpesa', 'reference' => 'REFERENCE-1',
                'amount' => 500.0, 'currency' => 'KES', 'counted' => null, 'refunded' => 0.0,
            ]],
            'totals' => ['subtotal' => 1000.0, 'discount' => 100.0, 'tax' => 124.14, 'tax_inclusive' => true, 'shipping' => 100.0],
            'order_total' => 1000.0, 'paid' => 500.0, 'balance' => 500.0, 'paid_label' => 'Amount received',
        ];
        $renderer = new \ReflectionMethod(\App\Services\PdfService::class, 'receiptDocument');
        $original = $renderer->invoke(null, $document);
        $redesigned = $renderer->invoke(null, $document, true);

        foreach (['A sample customer', 'A sample item', 'REFERENCE-1', 'KES 500', 'Balance due', 'KES 124.14'] as $value) {
            $this->assertStringContainsString($value, $original);
            $this->assertStringContainsString($value, $redesigned);
        }
        $this->assertStringContainsString('Prices include tax of KES 124.14', $original);
        $this->assertStringContainsString('Tax included</td><td class="s-v">KES 124.14', $redesigned);

        $paymentReceipt = \App\Services\PdfService::receipt([
            'receipt_number' => 'RCT-1', 'order_number' => 'ORDER-STYLE-1', 'currency_code' => 'KES',
            'payment' => ['method' => 'mpesa', 'reference' => 'REFERENCE-1', 'amount' => 500],
            'invoice_total' => 1000, 'paid_to_date' => 500, 'balance_due' => 500,
        ]);
        $this->assertStringContainsString('Received by (name &amp; signature)', $paymentReceipt);
        $this->assertStringNotContainsString('Electronically issued', $paymentReceipt);
        foreach (\App\Support\CustomerTerms::receipt() as $term) {
            $this->assertStringContainsString(htmlspecialchars($term), $paymentReceipt);
        }
    }

    public function test_redesigned_receipt_pdf_keeps_items_payments_and_issuer_across_pages(): void
    {
        $this->person('admin');
        $order = $this->order(30_000);
        $order->forceFill(['notes' => 'STAFF-ONLY-SECRET-NOTE'])->save();
        $product = \App\Models\Product::factory()->create();
        for ($i = 1; $i <= 30; $i++) {
            OrderItem::forceCreate([
                'order_id' => $order->id, 'product_id' => $product->id,
                'product_name' => sprintf('SAMPLE-ITEM-%03d', $i), 'sku' => sprintf('SKU-%03d', $i),
                'quantity' => 1, 'unit_price' => 1000, 'discount_amount' => 0, 'total_price' => 1000,
            ]);
        }
        for ($i = 1; $i <= 24; $i++) {
            Payment::factory()->create([
                'order_id' => $order->id, 'amount' => 500, 'status' => 'paid', 'currency_code' => 'KES',
                'payment_method' => 'mpesa', 'provider_reference' => sprintf('SAMPLE-PAY-%03d', $i), 'paid_at' => now(),
            ]);
        }

        $pages = [];
        $dompdf = $this->app->make('dompdf');
        $dompdf->setCallbacks([[
            'event' => 'end_frame',
            'f' => function ($frame, Canvas $canvas) use (&$pages): void {
                if ($frame instanceof Text && trim($frame->get_text()) !== '') {
                    $pages[$canvas->get_page_number()][] = trim($frame->get_text());
                }
            },
        ]]);
        $this->app->instance('dompdf', $dompdf);

        $response = $this->get("/api/v1/admin/pdf/orders/{$order->id}/receipt")->assertOk();
        $this->assertStringStartsWith('%PDF', (string) $response->getContent());
        $this->assertGreaterThan(1, count($pages), 'exercise real PDF page breaks');
        $text = implode(' ', array_map(fn (array $page) => implode(' ', $page), $pages));
        for ($i = 1; $i <= 30; $i++) {
            $this->assertSame(1, substr_count($text, sprintf('SAMPLE-ITEM-%03d', $i)), 'each item is rendered once');
        }
        for ($i = 1; $i <= 24; $i++) {
            $this->assertSame(1, substr_count($text, sprintf('SAMPLE-PAY-%03d', $i)), 'each settled payment is rendered once');
        }
        foreach (['KES 30,000', 'KES 12,000', 'KES 18,000', 'ELECTRONICALLY ISSUED'] as $expected) {
            $this->assertStringContainsString($expected, $text);
        }
        $this->assertStringNotContainsString('STAFF-ONLY-SECRET-NOTE', $text);
    }
}
