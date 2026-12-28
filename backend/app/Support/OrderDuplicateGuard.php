<?php

namespace App\Support;

use App\Models\Order;
use Illuminate\Support\Facades\DB;

/**
 * A recent identical basket is a reason to ask about an existing order.
 * Only the original request ID may replay a receipt. The warning never
 * discloses another customer's order details or payment link.
 */
final class OrderDuplicateGuard
{
    public const WINDOW_MINUTES = 30;
    private const CONFIRM_SECONDS = 300;

    public static function phone(?string $raw): ?string
    {
        if (!$raw || !preg_match('/^\+?[0-9 ().-]+$/', trim($raw))) {
            return null;
        }
        $number = Phone::e164($raw);
        return $number && preg_match('/^\+[1-9][0-9]{8,14}$/', $number)
            && (!str_starts_with($number, '+254') || strlen($number) === 13) ? $number : null;
    }

    /** Lock before any order writes, and keep it until the caller commits. */
    public static function lock(?string $phone): void
    {
        if ($phone !== null) {
            DB::selectOne('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ['order-phone:' . $phone]);
        }
    }

    /**
     * Standard line fields: product_id, variant_id, quantity, size,
     * measurements (structured), profile and made-to-order.
     * Split lines and differently ordered baskets have the same identity.
     */
    public static function basket(array $items): string
    {
        $grouped = [];
        foreach ($items as $item) {
            $measurements = $item['measurements'] ?? [];
            if (is_string($measurements)) {
                $decoded = json_decode($measurements, true);
                $measurements = is_array($decoded) ? $decoded : ['unparsed' => $measurements];
            }
            if (!is_array($measurements)) {
                $measurements = ['unparsed' => $measurements];
            }
            $measurements = array_map(fn ($v) => is_scalar($v) ? trim((string) $v) : $v, $measurements);
            ksort($measurements);
            $madeToOrder = (bool) ($item['made_to_order'] ?? false);
            $key = json_encode([
                (int) $item['product_id'],
                (int) ($item['variant_id'] ?? 0),
                $madeToOrder ? '' : mb_strtolower(trim((string) ($item['size'] ?? ''))),
                $measurements,
                $item['profile'] ?? null,
                $madeToOrder,
            ], JSON_THROW_ON_ERROR);
            $grouped[$key] = ($grouped[$key] ?? 0) + (int) $item['quantity'];
        }
        ksort($grouped);
        return hash('sha256', json_encode($grouped, JSON_THROW_ON_ERROR));
    }

    private static function storedBasket(Order $order): string
    {
        return self::basket($order->items->map(function ($item) {
            $size = null;
            if (preg_match('/^Ready-made — Size (.+)$/u', $item->notes ?? '', $m)) {
                $size = $m[1];
            }
            return [
                'product_id' => $item->product_id,
                'variant_id' => $item->product_variant_id,
                'quantity' => $item->quantity,
                'size' => $size,
                'measurements' => $item->measurement_values ?? [],
                'profile' => $item->measurement_profile_snapshot['profile'] ?? null,
                'made_to_order' => (bool) ($item->production_order_id || $item->measurement_values
                    || str_starts_with($item->notes ?? '', '__MTO__')),
            ];
        })->all());
    }

    /** Call while the phone advisory lock is held. */
    public static function challenge(?string $phone, array $items, string $requestId, string $requestFingerprint, ?string $token): ?array
    {
        if ($phone === null || !$items) {
            return null;
        }
        $basket = self::basket($items);
        $candidate = Order::withoutViewerScope()->with('items')
            ->where(function ($q) use ($phone) {
                $q->whereRaw('normalize_phone(orders.customer_phone) = ?', [$phone])
                    ->orWhere(function ($fallback) use ($phone) {
                        $fallback->where(function ($empty) {
                            $empty->whereNull('orders.customer_phone')->orWhere('orders.customer_phone', '');
                        })->whereHas('customer', fn ($customer) => $customer->whereRaw('normalize_phone(customers.phone) = ?', [$phone]));
                    });
            })
            ->whereNotIn('status', Order::DEAD_STATUSES)
            ->where('created_at', '>=', now()->subMinutes(self::WINDOW_MINUTES))
            ->orderByDesc('created_at')->orderByDesc('id')->get()
            ->first(fn (Order $order) => hash_equals(self::storedBasket($order), $basket));
        if (!$candidate) {
            return null;
        }

        $signature = static fn (int $expires): string => hash_hmac('sha256', json_encode([
            'duplicate-order-confirmation', $expires, $phone, $basket, $candidate->id,
            $requestId, $requestFingerprint,
        ], JSON_THROW_ON_ERROR), config('app.key'));
        $now = now()->timestamp;
        if ($token && preg_match('/^(\d{1,12})\.([a-f0-9]{64})$/D', $token, $m)) {
            $expires = (int) $m[1];
            if ($expires > $now && $expires <= $now + self::CONFIRM_SECONDS
                && hash_equals($signature($expires), $m[2])) {
                return null;
            }
        }
        $expires = $now + self::CONFIRM_SECONDS;
        return [
            'code' => 'POSSIBLE_DUPLICATE_ORDER',
            'message' => 'A similar order may already exist. Review existing orders before starting another.',
            'confirmation_token' => $expires . '.' . $signature($expires),
        ];
    }
}
