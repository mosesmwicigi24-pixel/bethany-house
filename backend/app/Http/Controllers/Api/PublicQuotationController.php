<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Order;
use App\Models\Quotation;
use App\Models\SalesDocument;
use App\Services\QuotationService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;

/**
 * Public, token-only customer view of a quotation (/quote/{token}) — the
 * customer-facing tail of the sales-document flow, mirroring the /pay/{token}
 * pay-link. The quote token IS the authorization; no login. The customer can
 * view their quote and accept it, which converts it into an invoice and hands
 * back the pay-link so they can pay immediately.
 */
class PublicQuotationController extends Controller
{
    /** What the customer is told when the quotation was voided (with its invoice). */
    public const VOID_MESSAGE = 'This quotation is no longer valid. Please contact us for a new quotation.';

    public function show(string $token): JsonResponse
    {
        if ($this->isVoid($token)) {
            return response()->json(['message' => self::VOID_MESSAGE, 'status' => Quotation::VOID], 410);
        }
        $quotation = $this->resolve($token);
        if (!$quotation) {
            return response()->json(['message' => 'Quotation link not found or expired.'], 404);
        }

        return DB::transaction(function () use ($quotation) {
            $current = Quotation::withoutViewerScope()->whereKey($quotation->id)->lockForUpdate()->firstOrFail();
            if ($current->status === Quotation::VOID) {
                return response()->json(['message' => self::VOID_MESSAGE, 'status' => Quotation::VOID], 410);
            }
            abort_if($current->quote_token_expires_at?->isPast(), 404);
            return response()->json(['quotation' => $this->publicView($current->load('items'))]);
        });
    }

    public function accept(Request $request, string $token): JsonResponse
    {
        // Before anything else: a void quotation still points at its
        // (cancelled) order, and the branch below would hand back its pay-link.
        if ($this->isVoid($token)) {
            return response()->json(['message' => self::VOID_MESSAGE, 'status' => Quotation::VOID], 410);
        }
        $quotation = $this->resolve($token);
        if (!$quotation) {
            return response()->json(['message' => 'Quotation link not found or expired.'], 404);
        }

        if ($quotation->converted_order_id) {
            // Already accepted — hand back the existing pay-link so the customer
            // can still pay (idempotent, friendly). Unscoped for the same reason
            // as resolve(): Order is bounded too, and the customer's pay-link
            // must not depend on whose session is attached to the request.
            $order = Order::withoutViewerScope()->find($quotation->converted_order_id);
            // Its order was cancelled after the quote was accepted (status
            // dropdown, not a void): no pay-link for a dead order.
            if ($order && ($refusal = \App\Support\PaymentGate::refuseCustomer($order))) {
                return $refusal;
            }
            return response()->json([
                'message'   => 'This quotation was already accepted.',
                'pay_token' => $order?->payment_token,
            ]);
        }
        if ($quotation->status !== Quotation::SENT) {
            return response()->json(['message' => 'This quotation can no longer be accepted.'], 422);
        }
        if ($quotation->items->isEmpty()) {
            return response()->json(['message' => 'This quotation has no items to accept.'], 422);
        }

        $input = $request->validate([
            'expected_revision' => [$quotation->neema_key ? 'required' : 'nullable', 'integer', 'min:0'],
        ]);
        $expected = isset($input['expected_revision']) ? (int) $input['expected_revision'] : null;
        $result = QuotationService::convertToInvoice($quotation, expectedRevision: $expected);

        return response()->json([
            'message'   => 'Quotation accepted. You can now pay your invoice.',
            'pay_token' => $result['order']->payment_token,
        ]);
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    /**
     * Was the quotation behind this link voided? Checked before the expiry
     * (a void also expires the link) so the customer is told it is no longer
     * valid rather than "not found". Unscoped for the same reason as resolve().
     */
    private function isVoid(string $token): bool
    {
        return Quotation::withoutViewerScope()->where('quote_token', $token)
            ->where('status', Quotation::VOID)->exists();
    }

    private function resolve(string $token): ?Quotation
    {
        // Outside the viewer boundary, deliberately. This page has no viewer —
        // the token IS the authorization, and the customer holding it is not a
        // member of staff. Left scoped, the quote would resolve or 404 by
        // accident of whoever happened to be signed in on the same browser:
        // the admin SPA serves this page from the same origin, so a clerk's
        // session cookie rides along, and a colleague's quote would vanish.
        $quotation = Quotation::withoutViewerScope()->with('items')->where('quote_token', $token)->first();
        if (!$quotation) {
            return null;
        }
        if ($quotation->quote_token_expires_at && $quotation->quote_token_expires_at->isPast()) {
            return null;
        }
        return $quotation;
    }

    /** A safe, customer-facing projection — no internal ids, users, or costs. */
    private function publicView(Quotation $quotation): array
    {
        $business = DB::table('settings')->whereIn('key', ['app_name', 'app_email', 'app_phone', 'app_address'])
            ->pluck('value', 'key');

        return [
            'quote_number'  => $quotation->quote_number,
            'revision'      => $quotation->documents()->where('type', SalesDocument::QUOTATION)->value('revision'),
            'status'        => $quotation->status,
            'currency_code' => $quotation->currency_code,
            'issued_at'     => optional($quotation->issued_at)->toIso8601String(),
            'valid_until'   => optional($quotation->valid_until)->toDateString(),
            'is_expired'    => $quotation->isExpired(),
            'is_accepted'   => $quotation->converted_order_id !== null,
            'served_by'     => $quotation->served_by,
            'customer'      => [
                'first_name' => $quotation->customer_first_name,
                'last_name'  => $quotation->customer_last_name,
            ],
            'items' => $quotation->items->map(fn ($i) => [
                'product_name' => $i->product_name,
                'variant_name' => $i->variant_name,
                'quantity'     => (int) $i->quantity,
                'unit_price'   => (float) $i->unit_price,
                'total_price'  => (float) $i->total_price,
            ])->values(),
            'totals' => [
                'subtotal'        => (float) $quotation->subtotal,
                'tax_amount'      => (float) $quotation->tax_amount,
                'shipping_amount' => (float) $quotation->shipping_amount,
                'total_amount'    => (float) $quotation->total_amount,
            ],
            'notes'    => $quotation->notes,
            'terms'    => $quotation->terms,
            'business' => [
                'name'    => $business['app_name'] ?? 'Bethany House',
                'email'   => $business['app_email'] ?? null,
                'phone'   => $business['app_phone'] ?? null,
                'address' => $business['app_address'] ?? null,
            ],
        ];
    }
}
