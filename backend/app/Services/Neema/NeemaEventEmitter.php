<?php

namespace App\Services\Neema;

use App\Jobs\DeliverNeemaEvent;
use App\Models\Order;
use App\Models\Quotation;
use App\Models\SalesDocument;
use App\Services\PaymentLinkService;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Queue;
use Throwable;

/** Queue a signed Neema event with the order write, without a network call. */
class NeemaEventEmitter
{
    public const QUEUE = 'neema-events';

    public static function emit(Order $order, string $type): void
    {
        if (!self::configured()) {
            return;
        }

        try {
            // Capture the current transition. A later update to this Eloquent
            // instance must never change the event that has already been queued.
            $partial = $type === 'payment.partial';
            $amount = $partial ? round($order->totalPaid(), 2) : (float) $order->total_amount;
            $currency = $order->currency_code ?: 'KES';
            $id = "hub:{$order->id}:{$type}";
            if ($partial) {
                $id .= ':' . $currency . ':' . number_format($amount, 2, '.', '');
            }

            $event = [
                'id' => $id,
                'type' => $type,
                'occurred_at' => now('UTC')->format('Y-m-d\\TH:i:s.uP'),
                'hub_order_id' => $order->id,
                'order_number' => $order->order_number,
                'customer_phone' => $order->customer_phone ?: ($order->customer?->phone ?: $order->user?->phone),
                'amount' => $amount,
                'currency' => $currency,
                'status' => $order->status,
                'payment_status' => $order->payment_status,
                'fulfillment_status' => $order->fulfillment_status,
                'public_url' => $order->public_token ? PaymentLinkService::publicUrl($order) : null,
            ];

            $managedQuote = $type === 'order.paid' && $order->sales_bucket === 'quoted'
                ? Quotation::withoutViewerScope()->where('converted_order_id', $order->id)
                    ->whereNotNull('neema_key')->first()
                : null;
            if ($managedQuote) {
                $invoice = SalesDocument::where('type', SalesDocument::INVOICE)
                    ->where('documentable_type', Order::class)->where('documentable_id', $order->id)->first();
                $receipt = $invoice ? SalesDocument::where('parent_document_id', $invoice->id)
                    ->where('type', SalesDocument::RECEIPT)->where('status', 'issued')->latest('id')->first() : null;
                // The quotation settlement service emits after both documents
                // are ready. An early order observer event must not win.
                if ($invoice?->status !== 'paid' || ! $receipt) {
                    return;
                }
                $event['invoice_number'] = $invoice->number;
                $event['receipt_number'] = $receipt->number;
                $event['quotation_conversation_id'] = $managedQuote->neema_conversation;
                $event['quotation_person_id'] = $managedQuote->neema_person;
                $event['payment_status'] = 'paid';
            }

            if ($type === 'order.shipped') {
                $shipment = $order->shipments()->whereNotIn('status', ['cancelled', 'failed'])
                    ->latest('id')->first();
                $event['tracking'] = $shipment?->tracking_number ? [
                    'number' => $shipment->tracking_number,
                    'carrier' => $shipment->carrier,
                ] : null;
            }

            self::emitRaw($event);
        } catch (Throwable $error) {
            self::recordQueueFailure($type, $error);
        }
    }

    public static function emitRaw(array $event): void
    {
        if (!self::configured()) {
            return;
        }

        try {
            // The existing database queue uses the same connection as orders.
            // A rollback also rolls back the queued row. The nested transaction
            // isolates a queue insert error from the order's own transaction.
            DB::transaction(fn () => Queue::connection('database')->pushOn(
                self::QUEUE, (new DeliverNeemaEvent($event))->beforeCommit()
            ));
        } catch (Throwable $error) {
            self::recordQueueFailure((string) ($event['type'] ?? 'unknown'), $error);
        }
    }

    private static function configured(): bool
    {
        return (string) config('services.neema.events_secret') !== ''
            && (string) config('services.neema.url') !== '';
    }

    private static function recordQueueFailure(string $type, Throwable $error): void
    {
        Log::error('Could not queue a Neema event', ['event_type' => $type, 'error_type' => get_class($error)]);
    }
}
