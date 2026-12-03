<?php

namespace App\Support;

use App\Models\Order;
use App\Models\Quotation;
use App\Models\User;
use Illuminate\Database\Eloquent\Builder;

/** Matches identifiers within an already scoped order query; never grants access. */
final class SalesSearch
{
    /** SQL equivalent of the public-text redaction's phone shapes, plus @. */
    private const CONTACT_IN_TEXT = '(@|(^|[^A-Za-z0-9_.])([+][0-9][0-9 ]{8,16}[0-9]|(254|0)[17][0-9]{2} ?[0-9]{3} ?[0-9]{3}|2[0-9]{11})([^A-Za-z0-9_]|$))';

    /** Match only non-contact free text when the route masks contacts. */
    public static function matchText($query, string $column, string $like, bool $canSeeContacts, bool $or = false): void
    {
        if (!preg_match('/^[a-z_]+\.[a-z_]+$/', $column)) throw new \InvalidArgumentException('Expected a qualified search column.');
        $method = $or ? 'orWhere' : 'where';
        $query->{$method}(function ($field) use ($column, $like, $canSeeContacts) {
            $field->where($column, 'ILIKE', $like);
            if (!$canSeeContacts) $field->whereRaw("COALESCE({$column}, '') !~* ?", [self::CONTACT_IN_TEXT]);
        });
    }

    public static function matchFullName($query, string $table, string $like, bool $canSeeContacts): void
    {
        if (!preg_match('/^[a-z_]+$/', $table)) throw new \InvalidArgumentException('Expected a search table.');
        $query->orWhere(function ($names) use ($table, $like, $canSeeContacts) {
            $value = "CONCAT({$table}.customer_first_name, ' ', {$table}.customer_last_name)";
            $names->whereRaw("{$value} ILIKE ?", [$like]);
            if (!$canSeeContacts) $names->whereRaw("{$value} !~* ?", [self::CONTACT_IN_TEXT]);
        });
    }

    /** Ambiguous numeric-only terms are treated as contacts for masked roles. */
    public static function isContactTerm(string $term): bool
    {
        if (str_contains($term, '@')) return true;
        if (!preg_match('/^[+\d\s().-]+$/u', $term)) return false;
        return strlen(preg_replace('/\D/', '', $term) ?? '') >= CustomerSearch::MIN;
    }

    public static function contactsAllowed(?User $user, string $permission, string $term): bool
    {
        $real = preg_replace('/[\s%_*?]+/u', '', $term) ?? '';
        // Punctuation in a phone-shaped query is formatting, not search
        // content: "89-" must not qualify as three characters and probe a
        // phone by its first two digits through the raw ILIKE branch.
        if (preg_match('/^[+\d\s().-]+$/u', $term)
            && strlen(preg_replace('/\D/', '', $term) ?? '') < CustomerSearch::MIN) {
            return false;
        }
        return mb_strlen($real) >= CustomerSearch::MIN
            && (CustomerContacts::policyFor($user, $permission)['contacts'] ?? null) === CustomerContacts::FULL;
    }

    public static function contactsVisible(?User $user, string $permission): bool
    {
        return (CustomerContacts::policyFor($user, $permission)['contacts'] ?? null) === CustomerContacts::FULL;
    }

    /**
     * Match a phone fragment across formatting characters in stored numbers.
     * Call only within a branch already authorized to search full contacts.
     * The identifier is restricted and the digit pattern is always bound.
     */
    public static function orWherePhoneFragment($query, string $column, string $term): void
    {
        if (!preg_match('/^[a-z_]+\.[a-z_]+$/', $column)) throw new \InvalidArgumentException('Expected a qualified phone column.');
        if (!preg_match('/^[+\d\s().-]+$/u', $term)) return;
        $digits = preg_replace('/\D/', '', $term) ?? '';
        if (strlen($digits) < CustomerSearch::MIN) return;
        $query->orWhereRaw("regexp_replace(COALESCE({$column}, ''), '[^0-9]', '', 'g') LIKE ?", ['%' . $digits . '%']);
    }

    public static function orders(Builder $query, string $term, ?User $user, bool $allowContacts = true): Builder
    {
        $like = CustomerSearch::contains($term);
        $contacts = $allowContacts && self::contactsAllowed($user, 'orders.view', $term);
        $visible = $allowContacts && self::contactsVisible($user, 'orders.view');
        // Names, references and document numbers are free text and may also
        // contain contacts. Masking the response is insufficient if the row
        // count itself can answer guesses of a hidden phone number or email.
        if (!$contacts && self::isContactTerm($term)) return $query->whereRaw('1 = 0');
        $phone = $contacts ? CustomerSearch::wholePhone($term) : null;
        return $query->where(function (Builder $q) use ($like, $phone, $contacts, $visible, $user, $term) {
            self::matchText($q, 'orders.order_number', $like, $visible);
            self::matchText($q, 'orders.customer_first_name', $like, $visible, true);
            self::matchText($q, 'orders.customer_last_name', $like, $visible, true);
            self::matchFullName($q, 'orders', $like, $visible);
            if ($contacts) {
                $q->orWhere('orders.customer_email', 'ILIKE', $like)
                    ->orWhere('orders.customer_phone', 'ILIKE', $like);
                self::orWherePhoneFragment($q, 'orders.customer_phone', $term);
                if ($phone !== null) $q->orWhereRaw('normalize_phone(orders.customer_phone) = normalize_phone(?)', [$phone]);
                if ($user?->can('customers.view') && self::contactsAllowed($user, 'customers.view', $term)) {
                    $q->orWhereHas('customer', function (Builder $c) use ($user, $like, $phone, $term) {
                        $c->visibleTo($user)->where(function (Builder $w) use ($like, $phone, $term) {
                            $w->where('customers.email', 'ILIKE', $like)->orWhere('customers.phone', 'ILIKE', $like);
                            self::orWherePhoneFragment($w, 'customers.phone', $term);
                            if ($phone !== null) $w->orWhereRaw('normalize_phone(customers.phone) = normalize_phone(?)', [$phone]);
                        });
                    });
                }
            }
            $q->orWhereExists(function ($d) use ($like, $visible) {
                $d->selectRaw('1')->from('sales_documents')->where('sales_documents.documentable_type', Order::class)
                    ->whereColumn('sales_documents.documentable_id', 'orders.id')
                    ->whereIn('sales_documents.type', ['invoice', 'receipt']);
                self::matchText($d, 'sales_documents.number', $like, $visible);
            });
            if ($user?->can('quotations.view')) {
                $quotes = Quotation::query()->select('converted_order_id')->whereNotNull('converted_order_id');
                self::matchText($quotes, 'quotations.quote_number', $like, $visible && self::contactsVisible($user, 'quotations.view'));
                $q->orWhereIn('orders.id', $quotes);
            }
            if ($user?->can('payments.view') && $user?->can('payments.transactions')) {
                $paymentContacts = $contacts && self::contactsAllowed($user, 'payments.view', $term);
                $q->orWhereExists(function ($p) use ($like, $user, $paymentContacts) {
                    $p->selectRaw('1')->from('payments')->whereColumn('payments.order_id', 'orders.id')
                        ->where(function ($w) use ($like, $paymentContacts) {
                            self::matchText($w, 'payments.payment_number', $like, $paymentContacts);
                            if ($paymentContacts) $w->orWhere('payments.provider_reference', 'ILIKE', $like)
                                ->orWhere('payments.provider_transaction_id', 'ILIKE', $like);
                        });
                    if (!FinancialVisibility::mayReadMoneyHistory($user)) $p->whereDate('payments.created_at', today()->toDateString());
                });
            }
        });
    }
}
