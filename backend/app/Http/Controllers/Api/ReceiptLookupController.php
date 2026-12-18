<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Customer;
use App\Models\Order;
use App\Support\CustomerOrderHistory;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;

/** Read-only exact receipt resolution, never a payment or order mutation. */
class ReceiptLookupController extends Controller
{
    public function __invoke(Request $request)
    {
        $input = $request->validate([
            'phone' => ['required', 'string', 'regex:/^\+[1-9][0-9]{8,14}$/'],
            'receipt' => ['required', 'string', 'max:255'],
            'expected_order_id' => ['nullable', 'integer', 'min:1'],
        ]);
        $receipt = trim($input['receipt']);
        if ($receipt === '') {
            return response()->json(['message' => 'A receipt number is required.'], 422);
        }
        $phone = $input['phone'];
        $customers = Customer::visibleTo($request->user())
            ->where(fn ($q) => $q->whereRaw('normalize_phone(customers.phone) = normalize_phone(?)', [$phone])
                ->orWhereHas('user', fn ($u) => $u->whereRaw('normalize_phone(users.phone) = normalize_phone(?)', [$phone])))
            ->get(['id', 'user_id']);
        if ($customers->count() > 1) {
            return response()->json(['status' => 'shared_phone']);
        }
        $customerIds = $customers->pluck('id')->all();
        $userIds = $customers->pluck('user_id')->filter()->all();
        $eligible = CustomerOrderHistory::readableBy($request->user())
            ->whereIn('orders.id', Order::query()->select('orders.id'))
            ->where(function ($q) use ($phone, $customerIds, $userIds) {
                $q->whereRaw('normalize_phone(orders.customer_phone) = normalize_phone(?)', [$phone]);
                if ($customerIds) $q->orWhereIn('orders.customer_id', $customerIds);
                if ($userIds) $q->orWhereIn('orders.user_id', $userIds);
            });
        $expected = $input['expected_order_id'] ?? null;
        if ($expected && !(clone $eligible)->where('orders.id', $expected)->exists()) {
            return response()->json(['status' => 'reference_conflict']);
        }
        // Search across all payments solely to detect collisions; never return
        // identifying information from another customer or outside the scope.
        $matches = DB::table('payments')->where(function ($q) use ($receipt) {
            foreach (['payment_number', 'provider_transaction_id', 'provider_reference'] as $column) {
                $q->orWhereRaw("LOWER(TRIM(payments.$column)) = LOWER(?)", [$receipt]);
            }
            $q->orWhereExists(function ($d) use ($receipt) {
                $d->selectRaw('1')->from('sales_documents as sd')
                    ->whereColumn('sd.payment_id', 'payments.id')
                    ->whereColumn('sd.documentable_id', 'payments.order_id')
                    ->where('sd.documentable_type', Order::class)
                    ->where('sd.type', 'receipt')->whereNotNull('sd.issued_at')
                    ->where('sd.status', 'issued')
                    ->whereRaw('LOWER(TRIM(sd.number)) = LOWER(?)', [$receipt]);
            });
        })->select('payments.id', 'payments.order_id', 'payments.status', 'payments.voided_at', 'payments.refunded_at', 'payments.refund_amount', 'payments.removed_at', 'payments.approval_status');
        // An unrelated customer's identifier alone must not reveal whether
        // it exists or collides elsewhere. Only test collisions after finding
        // a match within the authenticated customer's eligible orders.
        $ownMatches = (clone $matches)->whereIn('payments.order_id', (clone $eligible)->select('orders.id'))->limit(2)->get();
        if ($ownMatches->isEmpty()) return response()->json(['status' => 'receipt_unmatched']);
        if ($ownMatches->count() > 1 || (clone $matches)->limit(2)->get()->count() > 1) return response()->json(['status' => 'receipt_conflict']);
        $payment = $ownMatches->first();
        $order = (clone $eligible)->where('orders.id', $payment->order_id)->first(['orders.id', 'orders.order_number']);
        if (!$order) return response()->json(['status' => 'receipt_unmatched']);
        if ($expected && (int) $order->id !== (int) $expected) return response()->json(['status' => 'reference_conflict']);
        if ($payment->voided_at || $payment->removed_at || $payment->refunded_at || (float) $payment->refund_amount > 0 || $payment->approval_status === 'rejected' || !in_array($payment->status, ['paid', 'pending'], true)) {
            return response()->json(['status' => 'receipt_unmatched']);
        }
        return response()->json(['status' => 'receipt_matched', 'order_id' => $order->id, 'order_number' => $order->order_number, 'payment_id' => $payment->id]);
    }
}
