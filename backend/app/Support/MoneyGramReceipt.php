<?php

namespace App\Support;

use App\Models\Payment;
use Illuminate\Support\Facades\DB;

/** A MoneyGram/Western Union transfer reference represents one incoming payment. */
final class MoneyGramReceipt
{
    public static function normalize(?string $value): string
    {
        return strtoupper(preg_replace('/[\s-]+/u', '', trim((string) $value)));
    }

    public static function valid(string $reference): bool
    {
        return (bool) preg_match('/^[A-Z0-9]{6,64}$/D', $reference);
    }

    public static function expression(): string
    {
        return "COALESCE(NULLIF(regexp_replace(upper(coalesce(provider_reference, '')), '[[:space:]-]', '', 'g'), ''), NULLIF(regexp_replace(upper(coalesce(provider_transaction_id, '')), '[[:space:]-]', '', 'g'), ''))";
    }

    /** The unique SQL index also protects concurrent writes through other paths. */
    public static function alreadySettled(string $reference, int $paymentId): bool
    {
        DB::selectOne('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ['wu_moneygram:' . $reference]);

        return Payment::query()->where('payment_method', 'wu_moneygram')
            ->where('id', '!=', $paymentId)
            ->where(fn ($query) => $query->where('status', 'paid')->orWhere('approval_status', 'approved'))
            ->whereRaw(self::expression() . ' = ?', [$reference])->exists();
    }
}
