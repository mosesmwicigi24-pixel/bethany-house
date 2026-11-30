<?php

namespace App\Observers;

use App\Models\Order;
use App\Services\Neema\NeemaEventEmitter;

/** Snapshot order transitions before the model instance can be updated again. */
class OrderObserver
{
    /** POS sales are often created already-paid — that first save counts. */
    public function created(Order $order): void
    {
        if ($order->payment_status === 'paid') {
            NeemaEventEmitter::emit($order, 'order.paid');
        } elseif (in_array($order->payment_status, ['partial', 'partially_paid', 'deposit'], true)) {
            NeemaEventEmitter::emit($order, 'payment.partial');
        }
    }

    public function updated(Order $order): void
    {
        if ($order->wasChanged('payment_status')) {
            match ($order->payment_status) {
                'paid'           => NeemaEventEmitter::emit($order, 'order.paid'),
                'partial', 'partially_paid', 'deposit' => NeemaEventEmitter::emit($order, 'payment.partial'),
                'refunded'       => NeemaEventEmitter::emit($order, 'refund.requested'),
                default          => null,
            };
        }

        if ($order->wasChanged('status')) {
            match ($order->status) {
                // 'confirmed' is the moment an order becomes INCOME, and it had
                // no arm here at all: in 30 days production emitted order.paid,
                // order.production_started and order.delivered — never a
                // confirmation. So Neema could not show a confirmed order as
                // confirmed, because nothing ever told her.
                'confirmed'  => NeemaEventEmitter::emit($order, 'order.confirmed'),
                'processing' => NeemaEventEmitter::emit($order, 'order.production_started'),
                'shipped'    => NeemaEventEmitter::emit($order, 'order.shipped'),
                // Both terminal fulfilment states report as delivered. 'delivered'
                // is set by ShipmentController and likewise had no arm.
                'delivered'  => NeemaEventEmitter::emit($order, 'order.delivered'),
                'completed'  => NeemaEventEmitter::emit($order, 'order.delivered'),
                'cancelled'  => NeemaEventEmitter::emit($order, 'order.cancelled'),
                default      => null,
            };
        }
    }
}
