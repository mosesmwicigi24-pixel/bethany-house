<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\InterestCart;
use App\Services\DataScopeResolver;
use App\Support\Phone;
use Illuminate\Http\Request;

/**
 * Staff lookup over the interest ledger: paste the "cart BH-XXXX" token from
 * a customer's WhatsApp handoff message and see their cart in five seconds.
 *
 * Gated by orders.view — the person who serves a walk-in at the till is
 * exactly the person who answers the WhatsApp handoff. Pipeline truth only:
 * these are expressions of interest, shown apart from orders and never in
 * any sales, cash, or receivables figure.
 */
class InterestCartAdminController extends Controller
{
    /** GET /admin/interest-carts — search / list, newest first. */
    public function index(Request $request)
    {
        $validated = $request->validate([
            'q'        => 'nullable|string|max:60',
            'status'   => 'nullable|string|max:30',
            'channel'  => 'nullable|string|max:20',
            'per_page' => 'nullable|integer|min:1|max:100',
            'start_date' => 'nullable|date_format:Y-m-d',
            'end_date' => 'nullable|date_format:Y-m-d',
        ]);

        if (!empty($validated['start_date']) && !empty($validated['end_date']) && $validated['start_date'] > $validated['end_date']) {
            throw \Illuminate\Validation\ValidationException::withMessages(['end_date' => 'The end date must be on or after the start date.']);
        }

        $query = InterestCart::query()->orderByDesc('updated_at');

        // Phase 4A scope. A cart is a web/WhatsApp expression of interest and
        // carries NO outlet, so there is no "this shop's carts" to list. A
        // caller bounded to outlets (outlet manager) or to their own work
        // (cashier) gets:
        //   - the cart whose token the customer hands them — record-specific,
        //     the exact token, which is what the till actually does; and
        //   - carts that became an order at one of their outlets.
        // Never a browsable list of every lead's name and phone.
        $bounded = DataScopeResolver::outletIdsForUnowned($request->user(), 'orders.view');
        $term = trim((string) ($validated['q'] ?? ''));
        $user = $request->user();
        $visible = \App\Support\SalesSearch::contactsVisible($user, 'orders.view');
        $contacts = \App\Support\SalesSearch::contactsAllowed($user, 'orders.view', $term);
        if ($term !== '' && !$contacts && \App\Support\SalesSearch::isContactTerm($term)) {
            // A bounded viewer may still use a complete cart token, even when
            // it is numeric. Do not search other fields for this term, and
            // reject a stored token that itself contains a masked contact.
            $token = $bounded !== null ? $this->exactToken($term) : null;
            if ($token !== null) $this->matchExactToken($query, $token, $visible);
            else $query->whereRaw('1 = 0');
        } elseif ($bounded !== null) {
            $token = $this->exactToken($term);
            $outletOrders = \App\Models\Order::withoutViewerScope()->whereIn('orders.outlet_id', $bounded)->select('orders.order_number');
            $query->where(function ($scope) use ($token, $outletOrders, $term, $user, $visible, $contacts) {
                $scope->where(function ($linked) use ($outletOrders, $term, $user, $visible, $contacts) {
                    $linked->whereIn('interest_carts.order_ref', $outletOrders);
                    if ($term !== '') $this->matchTerm($linked, $term, $user, $visible, $contacts);
                });
                if ($token !== null) {
                    $scope->orWhere(function ($exact) use ($token, $visible) {
                        $this->matchExactToken($exact, $token, $visible);
                    });
                }
            });
        } elseif ($term !== '') {
            $this->matchTerm($query, $term, $user, $visible, $contacts);
        }
        if (!empty($validated['status'])) {
            $query->where('status', $validated['status']);
        }
        if (!empty($validated['channel'])) {
            $query->where('channel', $validated['channel']);
        }
        if (!empty($validated['start_date'])) $query->whereDate('interest_carts.created_at', '>=', $validated['start_date']);
        if (!empty($validated['end_date'])) $query->whereDate('interest_carts.created_at', '<=', $validated['end_date']);

        $page = $query->paginate((int) ($validated['per_page'] ?? 25));

        return response()->json($page);
    }

    /** Exact token only, with a stored-value contact guard for masked viewers. */
    private function matchExactToken($query, string $token, bool $visible): void
    {
        $tokenForms = array_unique([$token, str_starts_with($token, 'BH-') ? substr($token, 3) : 'BH-' . $token]);
        $query->whereIn(\Illuminate\Support\Facades\DB::raw('UPPER(interest_carts.token)'), $tokenForms);
        $query->where(function ($forms) use ($tokenForms, $visible) {
            foreach (array_values($tokenForms) as $index => $form) {
                \App\Support\SalesSearch::matchText($forms, 'interest_carts.token', \App\Support\CustomerSearch::escape($form), $visible, $index > 0);
            }
        });
    }

    /** Match within an already authorized cart scope; linked orders keep their own viewer scope. */
    private function matchTerm($query, string $term, $user, bool $visible, bool $contacts): void
    {
        $like = \App\Support\CustomerSearch::contains($term);
        $phone = $contacts ? \App\Support\CustomerSearch::wholePhone($term) : null;
        $canonical = $phone !== null ? Phone::canonical($phone) : null;
        $orders = \App\Support\SalesSearch::orders(\App\Models\Order::query()->select('orders.order_number'), $term, $user, $visible);
        $query->where(function ($w) use ($like, $visible, $canonical, $orders, $contacts, $term) {
            \App\Support\SalesSearch::matchText($w, 'interest_carts.token', $like, $visible);
            \App\Support\SalesSearch::matchText($w, 'interest_carts.name', $like, $visible, true);
            \App\Support\SalesSearch::matchText($w, 'interest_carts.order_ref', $like, $visible, true);
            if ($canonical !== null) $w->orWhere('interest_carts.phone_canonical', $canonical);
            if ($contacts) \App\Support\SalesSearch::orWherePhoneFragment($w, 'interest_carts.phone_canonical', $term);
            $w->orWhereIn('interest_carts.order_ref', $orders);
        });
    }

    /** A whole token as typed (no wildcards, no spaces), upper-cased; else null. */
    private function exactToken(string $q): ?string
    {
        $q = strtoupper(trim($q));

        return preg_match('/^[A-Z0-9][A-Z0-9_\-]{3,39}$/', $q) ? $q : null;
    }
}
