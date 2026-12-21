<?php

namespace App\Services;

use App\Models\Order;
use App\Models\Payment;
use App\Models\SalesDocument;
use Illuminate\Support\Facades\DB;

/**
 * Payment → receipt, the tail of the quotation → invoice → receipt flow.
 *
 * Called after a payment settles on an order. It participates ONLY for
 * quote-originated invoices — orders that carry an INVOICE row in
 * sales_documents (created by QuotationService::convertToInvoice). For any other
 * order (a POS sale, a plain online order) it is a no-op, so it can be called
 * from a shared settlement path without double-processing POS, which issues its
 * own receipt and commits its own stock inside recordPosPay/createSale.
 *
 * On each settled payment it issues an RCP receipt (one per payment — supporting
 * partial and full). When the invoice becomes fully paid it commits the reserved
 * stock (the commit half of the reservation Phase 2 held) and marks the invoice
 * paid. Everything is idempotent: one receipt per payment; commit guarded by
 * stock_committed_at.
 */
class ReceiptService
{
    /**
     * A payment reversed (PaymentReversal): the receipt issued for it is marked
     * void, with the reason kept in its snapshot, and the invoice goes back to
     * issued when the order is no longer fully paid. The receipt row stays —
     * a printed receipt must be findable as void, never missing.
     */
    public static function onPaymentReversed(Order $order, Payment $payment, string $reason, ?int $userId = null): ?SalesDocument
    {
        $receipt = SalesDocument::where('type', SalesDocument::RECEIPT)->where('payment_id', $payment->id)->first();
        if ($receipt && $receipt->status !== 'void') {
            $snapshot = $receipt->snapshot ?? [];
            $snapshot['void'] = ['reason' => $reason, 'by' => $userId, 'at' => now()->toIso8601String()];
            $receipt->update(['status' => 'void', 'snapshot' => $snapshot]);
        }
        $invoice = SalesDocument::where('type', SalesDocument::INVOICE)
            ->where('documentable_type', Order::class)->where('documentable_id', $order->id)->first();
        if ($invoice && $invoice->status === 'paid' && $order->totalPaid() + 0.01 < (float) $order->total_amount) {
            $invoice->update(['status' => 'issued']);
        }

        return $receipt;
    }

    public static function onPaymentSettled(Order $order, Payment $payment, ?int $userId = null): ?SalesDocument
    {
        // Money that lands on a dead order (a push approved before the cancel)
        // is recorded and flagged for a refund (LatePayment). It is not a sale:
        // no receipt against a voided invoice, no stock leaving the shelf, and
        // the invoice must not flip from void to paid.
        if (!$order->isPayable()) {
            return null;
        }

        $invoiceDoc = SalesDocument::where('type', SalesDocument::INVOICE)
            ->where('documentable_type', Order::class)
            ->where('documentable_id', $order->id)
            ->first();

        // Not a quote-originated invoice → POS/plain order handles itself.
        if (!$invoiceDoc) {
            return null;
        }

        // Only settled money produces a receipt.
        if (!$payment->isPaid()) {
            return null;
        }

        return DB::transaction(function () use ($order, $payment, $userId, $invoiceDoc) {
            // One receipt per payment (idempotent on re-delivered callbacks / retries).
            $receipt = SalesDocument::where('type', SalesDocument::RECEIPT)
                ->where('payment_id', $payment->id)
                ->first();
            $createdReceipt = $receipt === null;

            if ($createdReceipt) {
                $number  = DocumentNumberService::next('receipt');
                $receipt = SalesDocument::create([
                    'type'               => SalesDocument::RECEIPT,
                    'number'             => $number,
                    'documentable_type'  => Order::class,
                    'documentable_id'    => $order->id,
                    'parent_document_id' => $invoiceDoc->id,
                    'payment_id'         => $payment->id,
                    'issued_at'          => now(),
                    'status'             => 'issued',
                    'amount'             => (float) $payment->amount,
                    'currency_code'      => $order->currency_code,
                    'snapshot'           => self::snapshot($order, $payment, $number, $userId),
                    'created_by'         => $userId,
                ]);
            }

            // Fully paid → the goods leave the shelf: commit the reservation
            // (deduct physical count), mark the serialized units sold, close the
            // invoice. commitForOrder is idempotent (stock_committed_at guard).
            $order->refresh();
            if ($order->totalPaid() + 0.01 >= (float) $order->total_amount) {
                PosInventoryService::commitForOrder($order, $userId);
                ProductSerialService::syncSoldForOrder($order);
                $invoiceBecamePaid = $invoiceDoc->status !== 'paid';
                if ($invoiceBecamePaid) {
                    $invoiceDoc->update(['status' => 'paid']);
                }
                // A gateway can refresh the invoice on commit before it
                // writes the receipt. Queue the paid update at either seam,
                // once both documents actually exist.
                if (($createdReceipt || $invoiceBecamePaid)
                    && \App\Models\Quotation::withoutViewerScope()->where('converted_order_id', $order->id)
                        ->whereNotNull('neema_key')->exists()) {
                    \App\Services\Neema\NeemaEventEmitter::emit($order, 'order.paid');
                }
            }

            return $receipt;
        });
    }

    /** A receipt records THIS payment and the invoice balance after it. */
    private static function snapshot(Order $order, Payment $payment, string $receiptNumber, ?int $userId = null): array
    {
        $order->refresh();
        $paidToDate = $order->totalPaid();
        $balance    = max(0, (float) $order->total_amount - $paidToDate);

        // Who took the money. Falls back to whoever raised the order, since a
        // payment can settle through a gateway callback with no user attached.
        $servedBy = $userId
            ? optional(\App\Models\User::find($userId))->name
            : $order->creator?->name;

        return [
            'receipt_number' => $receiptNumber,
            'order_number'   => $order->order_number,
            'served_by'      => $servedBy ?: null,
            'issued_at'      => now()->toIso8601String(),
            'currency_code'  => $order->currency_code,
            'payment' => [
                'method'    => $payment->payment_method,
                'reference' => $payment->provider_reference,
                'amount'    => (float) $payment->amount,
                'currency_code' => $payment->currency_code ?: $order->currency_code,
                'paid_at'   => optional($payment->paid_at)->toIso8601String(),
            ],
            'invoice_total' => (float) $order->total_amount,
            'paid_to_date'  => round($paidToDate, 2),
            'balance_due'   => round($balance, 2),
            'fully_paid'    => $balance <= 0.01,
        ];
    }
}
