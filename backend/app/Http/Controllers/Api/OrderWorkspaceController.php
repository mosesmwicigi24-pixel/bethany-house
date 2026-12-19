<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Country;
use App\Models\Customer;
use App\Models\Order;
use App\Models\Payment;
use App\Models\User;
use App\Rules\CustomerPhone;
use App\Services\ActivityLogService;
use App\Services\DataScopeResolver;
use App\Support\CountryInference;
use App\Support\CustomerOrderHistory;
use App\Support\Phone;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Crypt;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

final class OrderWorkspaceController extends Controller
{
    private const CONTACT_EVENT = 'order_billing_contact_corrected';

    private const SERVICE_EVENTS = [
        'order_created_pos', 'customer_attached', 'payment_recorded', 'order_items_edited',
        'shipment_created', 'shipment_tracking_added', 'shipment_delivered', 'status_changed',
    ];

    private const TIMELINE_EVENTS = [
        'created' => 'Created the order',
        'order_created_pos' => 'Created a POS order',
        self::CONTACT_EVENT => 'Corrected customer details',
        'customer_attached' => 'Updated the customer',
        'note_added' => 'Added a note',
        'status_changed' => 'Updated order status',
        'order_items_edited' => 'Edited order items',
        'order_item_price_adjusted' => 'Changed an item price',
        'shipping_fee_updated' => 'Changed the shipping fee',
        'currency_changed' => 'Changed order currency',
        'order_currency_repriced' => 'Repriced the order',
        'deposit_terms_set' => 'Set deposit terms',
        'payment_recorded' => 'Recorded a payment',
        'pos_payment_recorded' => 'Recorded a POS payment',
        'payment_approved' => 'Approved a payment',
        'payment_rejected' => 'Rejected a payment',
        'payment_refunded' => 'Refunded a payment',
        'payment_removed' => 'Removed an incorrect payment',
        'payment_reversed' => 'Reversed a payment',
        'payment_voided' => 'Voided a payment',
        'payment_reassigned' => 'Reassigned a payment',
        'payment_details_revised' => 'Corrected payment details',
        'mpesa_payment_confirmed' => 'Confirmed an M-Pesa payment',
        'mpesa_payment_verified' => 'Verified an M-Pesa payment',
        'paystack_payment_confirmed' => 'Confirmed a Paystack payment',
        'paystack_payment_verified' => 'Verified a Paystack payment',
        'flutterwave_payment_confirmed' => 'Confirmed a Flutterwave payment',
        'refunded' => 'Recorded a refund',
        'voided' => 'Voided the order',
        'invoice_voided' => 'Voided the invoice',
        'invoice_revised' => 'Revised the invoice',
        'shipment_created' => 'Created a shipment',
        'shipment_tracking_added' => 'Updated shipment tracking',
        'shipment_delivered' => 'Delivered the shipment',
        'shipment_cancelled' => 'Cancelled the shipment',
    ];

    public function show(Request $request, int $id): JsonResponse
    {
        $viewer = $request->user();
        $order = Order::with(['user:id,first_name,last_name,email,phone', 'creator:id,first_name,last_name,email,avatar_url'])->findOrFail($id);
        [$revision, $billing] = $this->billing($order);
        $event = 'COALESCE(log.event, log.action)';
        $logs = $this->activity($id, $order->payments()->select('payments.id'))
            ->whereIn(DB::raw($event), array_keys(self::TIMELINE_EVENTS))
            // Payment-specific events describe the business action. Only an order's
            // own model creation should appear as "Created the order".
            ->whereRaw("($event <> ? OR log.subject_type = ?)", ['created', Order::class])
            ->limit(100)->get();
        $served = $this->activity($id)->whereIn('log.event', self::SERVICE_EVENTS)->whereNotNull('actor.id')->first();
        $servedActor = $served
            ? $this->actor($served->actor_email, $served->actor_avatar_url, $this->auditProperties($served))
            : $this->actor($order->creator?->email, $order->creator?->avatar_url, []);

        return response()->json([
            'billing' => $billing, 'billing_revision' => $revision,
            'billing_phone_country' => $this->phoneCountry($billing['customer_phone']),
            'can_edit_billing' => $this->canCorrect($order, $viewer),
            'last_served_by' => $served?->actor_name ?? $order->creator?->name,
            'last_served_at' => $served ? Carbon::parse($served->created_at, config('app.timezone'))->toIso8601String() : null,
            'last_served_actor' => $servedActor,
            'activity' => $logs->map(fn ($entry) => $this->timelineEntry($entry))->values(),
            'purchases' => $viewer->can('customers.insights') ? $this->purchases($order, $viewer, $request->integer('purchase_page', 1)) : null,
        ])->header('Cache-Control', 'no-store');
    }

    public function correctBilling(Request $request, int $id): JsonResponse
    {
        $actor = $request->user();
        return DB::transaction(function () use ($request, $id, $actor) {
            $order = Order::with('user:id,first_name,last_name,email,phone')->whereKey($id)->lockForUpdate()->firstOrFail();
            abort_unless($this->canCorrect($order, $actor), 403);
            [$revision, $before] = $this->billing($order);
            $input = $request->validate([
                'customer_first_name' => 'required|string|max:100',
                'customer_last_name' => 'present|nullable|string|max:100',
                'customer_email' => 'present|nullable|email|max:255',
                'customer_phone' => ['present', 'nullable', 'string', 'max:30', new CustomerPhone(array_filter([$before['customer_phone']]))],
                'reason' => 'required|string|min:5|max:500',
                'revision' => 'required|integer|min:0',
            ]);
            abort_unless((int) $input['revision'] === $revision, 409, 'Customer details changed. Reopen the form to review the current details.');
            $after = [
                'customer_first_name' => trim($input['customer_first_name']),
                'customer_last_name' => $input['customer_last_name'] ?? null,
                'customer_phone' => isset($input['customer_phone']) ? Phone::forStorage($input['customer_phone']) : null,
                'customer_email' => $input['customer_email'] ?? null,
            ];
            if ($after === $before) {
                throw ValidationException::withMessages(['customer_first_name' => 'Change at least one customer detail.']);
            }

            // Keep the original order identity and issued documents as captured.
            // The append-only audit event is authoritative for the current order contact.
            $fields = array_keys(array_diff_assoc($after, $before));
            $labels = array_unique(array_map(fn ($field) => match ($field) {
                'customer_email' => 'email',
                'customer_phone' => 'phone',
                default => 'name',
            }, $fields));
            ActivityLogService::log(self::CONTACT_EVENT, $order, [
                'fields' => $fields,
                'contact_change_record' => Crypt::encryptString(json_encode([
                    'before' => $before, 'after' => $after, 'reason' => trim($input['reason']),
                ], JSON_THROW_ON_ERROR)),
            ], 'Corrected customer details · '.implode(', ', $labels), $actor, required: true);

            return response()->json(['message' => 'Customer details updated.']);
        });
    }

    private function phoneCountry(?string $phone): ?string
    {
        if (!$phone) return null;
        $digits = preg_replace('/\D/', '', $phone);
        if (str_starts_with($digits, '00')) $digits = substr($digits, 2);
        $matches = Country::whereNotNull('phone_code')->get(['code', 'phone_code'])->map(fn (Country $country) => [
            'code' => $country->code, 'prefix' => preg_replace('/\D/', '', (string) $country->phone_code),
        ])->filter(fn (array $country) => $country['prefix'] !== '' && str_starts_with($digits, $country['prefix']))
            ->groupBy(fn (array $country) => strlen($country['prefix']))->sortKeysDesc()->first();

        // A shared calling code alone is insufficient to choose a country.
        if ($matches) {
            $match = $matches->first();
            return $matches->count() === 1 && !in_array($match['prefix'], ['1', '7'], true) ? strtoupper($match['code']) : null;
        }
        if (str_starts_with($digits, '1') || str_starts_with($digits, '7')) return null;
        return CountryInference::fromPhone($phone);
    }

    private function canCorrect(Order $order, User $actor): bool
    {
        if (!$actor->isActive() || !$actor->can('orders.edit') || in_array($order->status, ['voided', 'deleted'], true)) {
            return false;
        }

        return $actor->isSuperAdmin() || ($actor->hasRole('outlet_manager', 'sanctum')
            && in_array((int) $order->outlet_id, DataScopeResolver::outletIds($actor), true));
    }

    private function billing(Order $order): array
    {
        $entry = $this->activity((int) $order->id)->where('log.event', self::CONTACT_EVENT)->first();
        if ($entry) {
            $fields = json_decode($entry->properties, true, 512, JSON_THROW_ON_ERROR);
            $record = json_decode(Crypt::decryptString($fields['contact_change_record']), true, 512, JSON_THROW_ON_ERROR);
            return [(int) $entry->id, $record['after']];
        }
        $email = $order->user?->email ?? $order->customer_email;
        return [0, [
            'customer_first_name' => $order->user?->first_name ?? $order->customer_first_name,
            'customer_last_name' => $order->user?->last_name ?? $order->customer_last_name,
            'customer_phone' => Phone::forStorage($order->user?->phone ?? $order->customer_phone),
            'customer_email' => $email && !str_starts_with($email, 'noemail+') ? $email : null,
        ]];
    }

    private function activity(int $id, ?\Illuminate\Database\Eloquent\Relations\HasMany $payments = null)
    {
        return DB::table('activity_log as log')->leftJoin('users as actor', 'actor.id', '=', 'log.causer_id')
            ->where(function ($query) use ($id, $payments) {
                $query->where(fn ($order) => $order->where('log.subject_type', Order::class)->where('log.subject_id', $id));
                if ($payments) {
                    $query->orWhere(fn ($payment) => $payment->where('log.subject_type', Payment::class)
                        ->whereIn('log.subject_id', $payments->getQuery()));
                }
            })
            ->orderByDesc('log.created_at')->orderByDesc('log.id')->select([
                'log.id', 'log.event', 'log.action', 'log.description', 'log.properties', 'log.created_at',
                'actor.email as actor_email', 'actor.avatar_url as actor_avatar_url',
                DB::raw("NULLIF(TRIM(CONCAT(COALESCE(actor.first_name, ''), ' ', COALESCE(actor.last_name, ''))), '') as actor_name"),
            ]);
    }

    private function auditProperties(object $entry): array
    {
        return json_decode($entry->properties ?? '', true) ?: [];
    }

    private function actor(?string $email, ?string $avatar, array $properties): array
    {
        $agentEmail = (string) config('pos.agent_user_email');
        $isNeema = ($properties['_audit']['channel'] ?? null) === 'chat_agent'
            || ($email && $agentEmail !== '' && strcasecmp($email, $agentEmail) === 0);

        return ['kind' => $isNeema ? 'neema' : ($email ? 'person' : 'system'), 'avatar_url' => $avatar];
    }

    private function timelineEntry(object $entry): array
    {
        $event = $entry->event ?? $entry->action;
        $properties = $this->auditProperties($entry);
        return [
            'id' => $entry->id,
            'event' => $event,
            'actor' => $entry->actor_name,
            'actor_profile' => $this->actor($entry->actor_email, $entry->actor_avatar_url, $properties),
            'summary' => match ($event) {
                self::CONTACT_EVENT => $entry->description ?: 'Corrected customer details',
                'order_items_edited' => $this->lineChanges($properties),
                default => self::TIMELINE_EVENTS[$event],
            },
            'created_at' => Carbon::parse($entry->created_at, config('app.timezone'))->toIso8601String(),
        ];
    }

    private function lineChanges(array $properties): string
    {
        $changes = [];
        foreach (['added' => 'Added', 'removed' => 'Removed'] as $field => $verb) {
            $count = count((array) ($properties[$field] ?? []));
            if ($count > 0) {
                $changes[] = $verb.' '.$count.' '.($count === 1 ? 'item' : 'items');
            }
        }
        $updated = collect($properties['updated'] ?? []);
        $fieldChanged = fn (string $field): bool => $updated->contains(
            fn ($row) => isset($row['from'][$field], $row['to'][$field]) && $row['from'][$field] != $row['to'][$field],
        );
        if ($fieldChanged('unit_price')) $changes[] = 'Changed item prices';
        if ($fieldChanged('quantity')) $changes[] = 'Changed quantities';
        if ($fieldChanged('discount_amount')
            || (isset($properties['old_discount_amount'], $properties['new_discount_amount'])
                && $properties['old_discount_amount'] != $properties['new_discount_amount'])) {
            $changes[] = 'Changed the discount';
        }

        return $changes ? implode(' · ', $changes) : 'Edited order items';
    }

    private function purchases(Order $order, User $viewer, int $page): array
    {
        $customer = $order->customer_id ? Customer::visibleTo($viewer)->find($order->customer_id) : null;
        $history = $customer ? CustomerOrderHistory::of($customer, $viewer) : CustomerOrderHistory::readableBy($viewer);
        if (!$customer) {
            if (!$order->user_id) return ['data' => [], 'last_page' => 1, 'total' => 0];
            $history->where('orders.user_id', $order->user_id);
        }
        $results = $history->recognised()->where('orders.id', '<>', $order->id)
            ->with('items')->orderByDesc('orders.created_at')->orderByDesc('orders.id')->paginate(5, ['*'], 'purchase_page', max(1, min(1000, $page)));

        $openable = Order::whereIn('id', $results->getCollection()->modelKeys())->pluck('id')->keyBy(fn ($id) => $id);

        return [
            'data' => $results->getCollection()->map(fn (Order $purchase) => [
                'can_open' => $openable->has($purchase->id),
                'id' => $purchase->id, 'number' => $purchase->order_number, 'created_at' => $purchase->created_at,
                'amount' => $purchase->total_amount, 'currency' => $purchase->currency_code,
                'items' => $purchase->items->take(3)->map(fn ($item) => [
                    'name' => $item->product_name, 'quantity' => (int) $item->quantity,
                ])->values(),
                'more_items' => max(0, $purchase->items->count() - 3),
            ])->values(),
            'last_page' => $results->lastPage(), 'total' => $results->total(),
        ];
    }
}
