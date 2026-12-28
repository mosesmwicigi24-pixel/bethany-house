<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Order;
use App\Models\Payment;
use App\Services\NotificationService;
use App\Services\ActivityLogService;
use App\Services\ReceiptService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use App\Services\MpesaService;
use Illuminate\Support\Facades\Log;

/**
 * PublicPaymentController
 *
 * Handles the customer-facing payment link flow.
 * Routes are PUBLIC (no auth required).
 *
 * GET  /api/v1/pay/{token}          — fetch order details + available payment methods
 * POST /api/v1/pay/{token}/initiate — initiate a gateway payment (M-Pesa STK or Paystack)
 * GET  /api/v1/pay/{token}/status   — poll payment status
 */
class PublicPaymentController extends Controller
{
    // ── POST /api/v1/pay/{token}/currency {currency_code} ─────────────────────
    //
    // The buyer chooses to pay in US dollars or their own currency (owner,
    // 2026-11-05) — before any money has moved; after that only the super
    // admin changes it. The same switch as staff use (OrderCurrencySwitch):
    // every line re-priced from the price list, recorded in the audit trail.
    public function chooseCurrency(Request $request, string $token)
    {
        if ($refusal = $this->deadOrderRefusal($token)) {
            return $refusal;
        }
        $order = $this->resolveOrder($token);
        if (!$order || $this->isExpired($order)) {
            return response()->json(['message' => 'Payment link not found or has expired.'], 404);
        }
        $choices = \App\Support\SellableCurrency::billChoices($order->customer_country_code);
        $currency = strtoupper((string) $request->input('currency_code'));
        if (!in_array($currency, $choices, true)) {
            return response()->json(['message' => $choices ? 'Choose ' . implode(' or ', $choices) . '.' : 'This order is billed in its own currency.'], 422);
        }
        if (\App\Services\OrderCurrencySwitch::moneyHasMoved($order) !== null) {
            return response()->json(['message' => 'Payment has started on this order, so its currency is fixed. Contact us to change it.'], 409);
        }

        $r = \App\Services\OrderCurrencySwitch::toCountry($order->loadMissing('items'), (string) $order->customer_country_code, null,
            'buyer', $currency, 'Chosen by the customer on the payment page');
        if (!$r['ok']) {
            return response()->json(['message' => 'That currency is not available for this order. Contact us and we will help.'], 422);
        }

        return response()->json(['currency_code' => $r['currency_code'], 'changed' => $r['changed']]);
    }

    // ── GET /api/v1/pay/{token} ───────────────────────────────────────────────

    public function show(string $token)
    {
        if ($refusal = $this->deadOrderRefusal($token)) {
            return $refusal;
        }
        $order = $this->resolveOrder($token);
        if (!$order) {
            return response()->json(['message' => 'Payment link not found or has expired.'], 404);
        }

        // Business branding — DEFAULTS merged with DB values via shared helper
        $settings = \App\Http\Controllers\Api\SettingController::getAll();

        $availableMethods = self::availableMethodsFor($order);

        // Calculate remaining balance (customer may only owe a partial amount)
        $totalPaid      = Payment::where('order_id', $order->id)->where('status', 'paid')->sum(DB::raw(\App\Support\PaymentCredit::grossSql('payments')));
        $amountDue      = max(0, $order->total_amount - $totalPaid);

        return response()->json([
            'order_number'      => $order->order_number,
            'total_amount'      => (float) $order->total_amount,
            'amount_due'        => (float) $amountDue,
            'tax_amount'        => (float) $order->tax_amount,
            'prices_include_tax'=> (bool) ($order->prices_include_tax ?? false),
            'currency_code'     => $order->currency_code,
            'payment_status'    => $order->payment_status,
            'available_methods' => $availableMethods,
            'business_name'     => $settings['app_name'] ?? 'Bethany House',
            'business_logo'     => $settings['app_logo_url'] ?? null,
            'business_tagline'  => $settings['app_tagline'] ?? null,
            'customer_first_name' => $order->customer_first_name ?? $order->user?->first_name,
            // The page doubles as the customer's receipt — it must say WHO paid.
            'customer_name'     => trim(implode(' ', array_filter([
                                        $order->customer_first_name ?? $order->user?->first_name,
                                        $order->customer_last_name ?? $order->user?->last_name,
                                    ]))) ?: null,
            // Returned IN FULL. Masking was added here and then removed at the
            // owner's explicit direction (2026-08-08): the page is the customer's
            // own receipt and they want to see their own number on it. Recorded
            // so a later pass does not 'helpfully' re-mask it — the trade-off is
            // known and accepted, namely that a forwarded /pay/{token} link
            // carries a complete number.
            'customer_phone'    => $order->customer_phone ?? $order->user?->phone,
            'is_international'  => (bool) ($order->is_international ?? false),
            // The buyer's own choice of currency (owner, 2026-11-05): US dollars or
            // their country's, until money starts to move. Empty: no choice.
            'currency_choices'  => \App\Services\OrderCurrencySwitch::moneyHasMoved($order) === null && !$this->isExpired($order)
                ? \App\Support\SellableCurrency::billChoices($order->customer_country_code)
                : [],
            'expires_at'        => $order->payment_token_expires_at?->toISOString(),
            'is_expired'        => $this->isExpired($order),
            // The customer's durable receipt. THIS is where a paid customer
            // should land — the old paid screen showed a green tick and an
            // order number and nothing else, which is not a receipt.
            'public_url'        => $order->public_token
                ? \App\Services\PaymentLinkService::publicUrl($order)
                : null,
            // "Back to your order" target on the storefront (null when no
            // storefront is configured) — the customer's live receipt page.
            'continue_url'      => ($sf = rtrim((string) config('app.storefront_url'), '/'))
                ? $sf . '/order/' . rawurlencode($order->order_number)
                : null,
        ]);
    }

    // ── POST /api/v1/pay/{token}/initiate ─────────────────────────────────────

    public function initiate(Request $request, string $token)
    {
        if ($refusal = $this->deadOrderRefusal($token)) {
            return $refusal;
        }
        $order = $this->resolveOrder($token);
        if (!$order) {
            return response()->json(['message' => 'Payment link not found or expired.'], 404);
        }

        if ($order->payment_status === 'paid') {
            return response()->json(['message' => 'This order has already been paid.'], 422);
        }

        $validated = $request->validate([
            'method'  => 'required|string',
            'phone'   => 'nullable|string|max:20',
            'email'   => 'nullable|email|max:200',
        ]);

        $method = $validated['method'];
        // Accept 'card_paystack' as an alias for 'paystack'
        if ($method === 'card_paystack') $method = 'paystack';

        // Manual / instructional methods (Mukuru, Western Union/MoneyGram,
        // M-Pesa-to-number): the customer pays out-of-band and uploads proof.
        // Record a pending payment for staff to verify — no gateway call.
        $methodRow = DB::table('payment_methods')->where('code', $method)->first();
        // Same country gate show() applies — hiding an option is UX, refusing
        // it is the contract (someone can still POST a hidden method's code).
        if ($methodRow && !self::methodWorksForCustomer($methodRow, $order)) {
            return response()->json(['message' => 'This payment method is not available in your country.'], 422);
        }
        if ($methodRow && $methodRow->type === 'manual') {
            return $this->initiateManual($order, $method);
        }

        if ($method === 'mpesa' && empty($validated['phone'])) {
            return response()->json(['message' => 'Phone number is required for M-Pesa.'], 422);
        }
        // M-Pesa moves shillings; a USD order is paid by card or bank.
        if ($method === 'mpesa' && strtoupper((string) $order->currency_code) !== 'KES') {
            return response()->json(['message' => "M-Pesa takes shillings; this order is in {$order->currency_code}. Please pay by card or bank transfer."], 422);
        }
        if ($method === 'paystack' && empty($validated['email'])) {
            return response()->json(['message' => 'Email address is required for card payment.'], 422);
        }

        return match ($method) {
            'mpesa'        => $this->initiateMpesa($order, $validated['phone']),
            'paystack'     => $this->initiatePaystack($order, $validated['email']),
            'bank_transfer'=> $this->initiateBankTransfer($order),
            default        => response()->json(['message' => 'Unsupported payment method.'], 422),
        };
    }

    // ── GET /api/v1/pay/{token}/status ────────────────────────────────────────

    public function status(string $token)
    {
        $order = $this->resolveOrder($token);
        if (!$order) {
            return response()->json(['message' => 'Not found.'], 404);
        }

        $latestPayment = Payment::where('order_id', $order->id)
            ->latest()
            ->first();

        return response()->json([
            'payment_status'      => $order->payment_status,
            'order_status'        => $order->status,
            'payable'             => $order->isPayable(),
            'latest_payment'      => $latestPayment ? [
                'status'               => $latestPayment->status,
                'method'               => $latestPayment->payment_method,
                'amount'               => (float) $latestPayment->amount,
                'provider_reference'   => $latestPayment->provider_reference,
                'requires_approval'    => (bool) $latestPayment->requires_approval,
                'approval_status'      => $latestPayment->approval_status,
            ] : null,
        ]);
    }

    // ── POST /api/v1/pay/{token}/mpesa-callback ───────────────────────────────

    public function mpesaCallback(Request $request, string $token)
    {
        $order = Order::where('payment_token', $token)->first();
        if (!$order) {
            return response()->json(['ResultCode' => 1, 'ResultDesc' => 'Order not found']);
        }

        // A callback is a notice, never proof: anyone holding the link can
        // post one. It only names the prompt; Safaricom's own answer about
        // that prompt is what settles (security audit 2026-11-19).
        $data              = ['Body' => ['stkCallback' => (array) $request->input('Body.stkCallback', [])]];
        $checkoutRequestId = (string) ($data['Body']['stkCallback']['CheckoutRequestID'] ?? '');
        Log::info('PublicPayment M-Pesa callback', [
            'order_id'            => $order->id,
            'checkout_request_id' => $checkoutRequestId,
            'result_code'         => $data['Body']['stkCallback']['ResultCode'] ?? null,
        ]);

        if ($checkoutRequestId === '' || !\App\Services\MpesaService::isConfigured()) {
            return response()->json(['ResultCode' => 1, 'ResultDesc' => 'Rejected'], 400);
        }

        try {
            // Only a prompt still waiting — a code the customer typed in is
            // held for approval and is not this door's to touch.
            $payment = Payment::where('order_id', $order->id)
                ->where('provider_reference', $checkoutRequestId)
                ->where('payment_method', 'mpesa')
                ->where('status', 'pending')
                ->where(fn ($q) => $q->whereNull('requires_approval')->orWhere('requires_approval', false))
                ->first();

            if (!$payment) {
                return response()->json(['ResultCode' => 0, 'ResultDesc' => 'Accepted']);
            }

            $paid = \App\Services\MpesaService::promptWasPaid($checkoutRequestId);
            if ($paid === null) {
                Log::warning('PublicPayment M-Pesa callback: Safaricom gave no answer, payment left pending', ['payment_id' => $payment->id]);
                return response()->json(['ResultCode' => 0, 'ResultDesc' => 'Accepted']);
            }
            $resultCode = $paid ? 0 : 1;

            DB::transaction(function () use ($payment, $order, $resultCode, $data) {
                if ($resultCode === 0) {
                    $meta = $data['Body']['stkCallback']['CallbackMetadata']['Item'] ?? [];
                    $receipt = collect($meta)->firstWhere('Name', 'MpesaReceiptNumber')['Value'] ?? null;
                    $paidAmount = (float) (collect($meta)->firstWhere('Name', 'Amount')['Value'] ?? 0);

                    // The callback carries the real settled amount — it must cover the
                    // recorded payment. An underpayment is held for staff review, not
                    // auto-settled, so a partial STK can't close a full order.
                    if ($paidAmount + 0.001 < (float) $payment->amount) {
                        $payment->update([
                            'status'             => 'pending',
                            'provider_reference' => $receipt ?? $payment->provider_reference,
                            'requires_approval'  => true,
                            'approval_status'    => 'pending_review',
                            'notes'              => trim(($payment->notes ?? '') . " [system] STK amount {$paidAmount} < expected {$payment->amount}; held for review."),
                        ]);
                        $order->update(['payment_status' => 'pending_approval']);
                        return;
                    }

                    $payment->update([
                        'status'             => 'paid',
                        'provider_reference' => $receipt ?? $payment->provider_reference,
                        'paid_at'            => now(),
                    ]);

                    $order->refresh();
                    $order->syncPaymentStatus();
                    $order->refresh();

                    if ($order->payment_status === 'paid' && in_array($order->status, ['pending', 'processing'])) {
                        $order->update(['status' => 'confirmed']);
                    }

                    // Quote-originated invoice? Issue the receipt + commit stock when
                    // fully paid. No-op for plain online orders; best-effort so a
                    // receipt hiccup can't undo the M-Pesa settlement.
                    try {
                        ReceiptService::onPaymentSettled($order, $payment, null);
                    } catch (\Throwable $e) {
                        Log::warning('Receipt/commit after M-Pesa callback failed', ['order_id' => $order->id, 'error' => $e->getMessage()]);
                    }

                    NotificationService::paymentReceived(
                        $payment->id,
                        $payment->payment_number,
                        $order->id,
                        $order->order_number,
                        (float) $payment->amount,
                        $order->currency_code,
                        'mpesa'
                    );
                } else {
                    $payment->update(['status' => 'failed']);
                }
            });

        } catch (\Exception $e) {
            Log::error('PublicPayment M-Pesa callback error', ['error' => $e->getMessage()]);
        }

        return response()->json(['ResultCode' => 0, 'ResultDesc' => 'Accepted']);
    }

    // ── Private: M-Pesa STK Push ──────────────────────────────────────────────

    private function initiateMpesa(Order $order, string $phone)
    {
        try {
            // Load M-Pesa config from settings table (DB-driven, not hardcoded)
            $config = $this->mpesaConfig();

            if (!$config) {
                return response()->json(['message' => 'M-Pesa is not configured. Please contact support.'], 503);
            }

            // Normalise phone
            $phone = preg_replace('/[^0-9]/', '', $phone);
            if (str_starts_with($phone, '0')) {
                $phone = '254' . substr($phone, 1);
            }
            if (!str_starts_with($phone, '254')) {
                $phone = '254' . $phone;
            }

            $baseUrl = $config['environment'] === 'production'
                ? 'https://api.safaricom.co.ke'
                : 'https://sandbox.safaricom.co.ke';

            // Get access token
            $tokenResponse = Http::withBasicAuth($config['consumer_key'], $config['consumer_secret'])
                ->timeout(15)
                ->get("{$baseUrl}/oauth/v1/generate?grant_type=client_credentials");

            if (!$tokenResponse->successful()) {
                throw new \Exception('Failed to obtain M-Pesa access token');
            }

            $accessToken = $tokenResponse->json()['access_token'];
            $timestamp   = date('YmdHis');
            $password    = base64_encode($config['shortcode'] . $config['passkey'] . $timestamp);

            // Use a per-token callback URL so we can identify the order
            $callbackUrl = url("/api/v1/pay/{$order->payment_token}/mpesa-callback");

            $stkResponse = Http::withToken($accessToken)
                ->timeout(20)
                ->post("{$baseUrl}/mpesa/stkpush/v1/processrequest", [
                    'BusinessShortCode' => $config['shortcode'],
                    'Password'          => $password,
                    'Timestamp'         => $timestamp,
                    'TransactionType'   => 'CustomerPayBillOnline',
                    'Amount'            => (int) ceil(self::amountDue($order)),
                    'PartyA'            => $phone,
                    'PartyB'            => $config['shortcode'],
                    'PhoneNumber'       => $phone,
                    'CallBackURL'       => $callbackUrl,
                    'AccountReference'  => $order->order_number,
                    'TransactionDesc'   => "Payment for Order #{$order->order_number}",
                ]);

            if (!$stkResponse->successful()) {
                throw new \Exception('STK push failed: ' . $stkResponse->body());
            }

            $responseData      = $stkResponse->json();
            $checkoutRequestId = $responseData['CheckoutRequestID'] ?? null;

            // Record pending payment
            Payment::create([
                'recorded_by' => null,   // customer on the public pay page (4D)
                'order_id'           => $order->id,
                'payment_method'     => 'mpesa',
                'amount'             => self::amountDue($order),
                'currency_code'      => $order->currency_code,
                'status'             => 'pending',
                'provider_reference' => $checkoutRequestId,
                'phone_number'       => $phone,
                'tax_inclusive'      => $order->prices_include_tax ?? true,
            ]);

            return response()->json([
                'message'             => 'STK push sent. Check your phone to complete payment.',
                'checkout_request_id' => $checkoutRequestId,
            ]);

        } catch (\Exception $e) {
            Log::error('PublicPayment M-Pesa error', ['order_id' => $order->id, 'error' => $e->getMessage()]);
            return response()->json(['message' => 'M-Pesa payment failed. Please try again.'], 500);
        }
    }

    // ── Private: Paystack ─────────────────────────────────────────────────────

    private function initiatePaystack(Order $order, string $email)
    {
        try {
            $config = $this->paystackConfig();
            if (!$config) {
                return response()->json(['message' => 'Card payments are not configured. Please contact support.'], 503);
            }

            $callbackUrl = url("/pay/{$order->payment_token}?status=returned");

            $response = Http::withToken($config['secret_key'])
                ->timeout(15)
                ->post('https://api.paystack.co/transaction/initialize', [
                    'email'        => $email,
                    'amount'       => (int) round(self::amountDue($order) * 100),
                    'currency'     => $order->currency_code,
                    'reference'    => $order->order_number . '-' . time(),
                    'callback_url' => $callbackUrl,
                    'metadata'     => [
                        'order_id'     => $order->id,
                        'order_number' => $order->order_number,
                        'payment_token'=> $order->payment_token,
                    ],
                ]);

            if (!$response->successful()) {
                throw new \Exception('Failed to initialize Paystack: ' . $response->body());
            }

            $data = $response->json()['data'];

            Payment::create([
                'recorded_by' => null,   // customer on the public pay page (4D)
                'order_id'           => $order->id,
                'payment_method'     => 'card',
                'amount'             => self::amountDue($order),
                'currency_code'      => $order->currency_code,
                'status'             => 'pending',
                'provider_reference' => $data['reference'],
                'tax_inclusive'      => $order->prices_include_tax ?? true,
            ]);

            return response()->json([
                'message'           => 'Redirecting to payment page.',
                'authorization_url' => $data['authorization_url'],
                'reference'         => $data['reference'],
            ]);

        } catch (\Exception $e) {
            Log::error('PublicPayment Paystack error', ['order_id' => $order->id, 'error' => $e->getMessage()]);
            return response()->json(['message' => 'Card payment failed. Please try again.'], 500);
        }
    }

    // ── Bank transfer: record intent ─────────────────────────────────────────

    private function initiateBankTransfer(Order $order): \Illuminate\Http\JsonResponse
    {
        return $this->initiateManual($order, 'bank_transfer');
    }

    // Shared "record intent → customer uploads proof → staff verifies" path for
    // every manual method (bank transfer, Mukuru, Western Union/MoneyGram,
    // M-Pesa-to-number). No gateway call; the payment awaits admin approval.
    private function initiateManual(Order $order, string $methodCode): \Illuminate\Http\JsonResponse
    {
        return DB::transaction(function () use ($order, $methodCode) {
            // Serialise all public manual attempts on this order. A retry or a
            // second browser must see the first pending intent before creating
            // another; settled balances are recalculated under the same lock.
            $order = Order::withoutViewerScope()->whereKey($order->id)->lockForUpdate()->firstOrFail();
            $amount = self::amountDue($order);
            if (!$order->isPayable() || $amount <= 0 || $order->payment_status === 'paid') {
                return response()->json(['message' => 'This order is no longer payable.'], 422);
            }

            $payment = Payment::where('order_id', $order->id)
                ->where('payment_method', $methodCode)
                ->where('currency_code', $order->currency_code)
                ->where('amount', $amount)
                ->where('status', 'pending')
                ->where('requires_approval', true)
                ->where('approval_status', 'pending_review')
                ->orderByRaw('CASE WHEN proof_of_payment_path IS NULL THEN 1 ELSE 0 END')
                ->orderBy('id')->first();

            if ($payment) {
                return response()->json([
                    'message' => 'Your existing payment request is ready for proof.',
                    'payment_id' => $payment->id,
                    'reused' => true,
                ]);
            }

            $payment = Payment::create([
                'recorded_by' => null,
                'order_id' => $order->id,
                'payment_method' => $methodCode,
                'amount' => $amount,
                'currency_code' => $order->currency_code,
                'status' => 'pending',
                'requires_approval' => true,
                'approval_status' => 'pending_review',
                'tax_inclusive' => $order->prices_include_tax ?? true,
            ]);

            $totalPending = Payment::where('order_id', $order->id)
                ->whereIn('status', ['pending'])->sum(DB::raw(\App\Support\PaymentCredit::grossSql('payments')));
            if ($totalPending > 0 && Payment::where('order_id', $order->id)->where('status', 'paid')->sum(DB::raw(\App\Support\PaymentCredit::grossSql('payments'))) == 0) {
                $order->update(['payment_status' => 'pending_approval']);
            }

            return response()->json([
                'message' => 'Payment recorded. Please upload your proof of payment.',
                'payment_id' => $payment->id,
            ]);
        });
    }

    // ── POST /api/v1/pay/{token}/upload-proof ─────────────────────────────────
    // Public endpoint — no auth required. Customer uploads bank transfer proof.

    public function uploadProof(Request $request, string $token)
    {
        if ($refusal = $this->deadOrderRefusal($token)) {
            return $refusal;
        }
        $order = $this->resolveOrder($token);
        if (!$order) {
            return response()->json(['message' => 'Payment link not found or expired.'], 404);
        }

        $validated = $request->validate([
            'payment_id' => 'required|integer',
            'proof'      => 'required|file|mimes:jpg,jpeg,png,pdf,webp|max:10240',
        ]);

        $payment = Payment::where('id', $validated['payment_id'])
            ->where('order_id', $order->id)
            ->firstOrFail();

        if ($payment->approval_status === 'approved') {
            return response()->json(['message' => 'This payment has already been approved.'], 422);
        }

        // Store file
        $path = $request->file('proof')->store("payment-proofs/{$order->id}", 'private');

        $payment->update([
            'proof_of_payment_path' => $path,
            'proof_uploaded_at'     => now(),
            'approval_status'       => 'pending_review',
        ]);

        // Notify admins that proof has been uploaded
        try {
            NotificationService::paymentApprovalRequired(
                $payment->id,
                $payment->payment_number ?? (string) $payment->id,
                $order->id,
                $order->order_number,
                (float) $payment->amount,
                $order->currency_code,
                $order->customer_country_code ?? ''
            );

            ActivityLogService::log('payment_proof_uploaded', $order, [
                'payment_id' => $payment->id,
                'method'     => 'bank_transfer',
                'amount'     => (float) $payment->amount,
                'currency'   => $order->currency_code,
                'source'     => 'customer_payment_link',
            ]);
        } catch (\Exception) {}

        return response()->json(['message' => 'Proof uploaded successfully. Our team will verify your payment shortly.']);
    }

    // ── POST /api/v1/pay/{token}/mpesa-confirm ───────────────────────────────────
    // Customer has already paid via M-Pesa (paybill / till) and enters the
    // confirmation code from their SMS. We:
    //   1. Create a pending Payment record linked to the order
    //   2. Run a Daraja Transaction Status query to verify the code
    //   3. If confirmed → mark paid, sync order
    //   4. If Daraja is unavailable → record as pending for admin to review

    public function confirmMpesa(Request $request, string $token)
    {
        if ($refusal = $this->deadOrderRefusal($token)) {
            return $refusal;
        }
        $order = $this->resolveOrder($token);
        if (!$order) {
            return response()->json(['message' => 'Payment link not found or expired.'], 404);
        }

        if ($order->payment_status === 'paid') {
            return response()->json(['message' => 'This order is already fully paid.'], 422);
        }

        $validated = $request->validate([
            'transaction_code' => 'required|string|max:20',
        ]);

        $code = strtoupper(trim($validated['transaction_code']));

        // Prevent duplicate submission of the same code
        $existing = Payment::where('order_id', $order->id)
            ->where('provider_reference', $code)
            ->first();
        if ($existing && $existing->status === 'paid') {
            return response()->json(['message' => 'This transaction code has already been recorded.'], 422);
        }

        try {
            // A customer-submitted M-Pesa transaction code is an UNVERIFIED CLAIM,
            // not proof of payment. (The Daraja TransactionStatusQuery only returns
            // a "query accepted" code synchronously — the real result arrives async
            // — so trusting it settled orders for free.) We therefore always record
            // the code as pending / requires-approval and let staff (or the async
            // STK callback with real settlement metadata) confirm it. Never paid here.
            DB::transaction(function () use ($order, $code) {
                Payment::create([
                    'recorded_by' => null,   // customer on the public pay page (4D)
                    'order_id'           => $order->id,
                    'payment_method'     => 'mpesa',
                    'amount'             => self::amountDue($order),
                    'currency_code'      => $order->currency_code,
                    'status'             => 'pending',
                    'provider_reference' => $code,
                    'requires_approval'  => true,
                    'approval_status'    => 'pending_review',
                    'tax_inclusive'      => $order->prices_include_tax ?? true,
                    'paid_at'            => null,
                ]);

                $order->update(['payment_status' => 'pending_approval']);
            });

            $payment = Payment::where('order_id', $order->id)
                ->where('provider_reference', $code)
                ->latest()->first();

            try {
                NotificationService::paymentApprovalRequired(
                    $payment->id,
                    $payment->payment_number ?? (string) $payment->id,
                    $order->id,
                    $order->order_number,
                    (float) $payment->amount,
                    $order->currency_code,
                    $order->customer_country_code ?? ''
                );
            } catch (\Exception) {}

            return response()->json([
                'message'        => 'Payment recorded. Our team will verify your transaction code and confirm shortly.',
                'payment_status' => 'pending_approval',
                'confirmed'      => false,
            ]);

        } catch (\Exception $e) {
            Log::error('PublicPayment confirmMpesa error', [
                'order_id' => $order->id,
                'error'    => $e->getMessage(),
            ]);
            return response()->json([
                'message' => 'Could not process your transaction code. Please try again or contact support.',
            ], 500);
        }
    }

    // ── POST /api/v1/pay/{token}/paystack-verify ─────────────────────────────
    // Called when customer returns from Paystack redirect with a reference param.
    // Verifies the reference with Paystack API and marks payment paid if confirmed.

    public function verifyPaystack(Request $request, string $token)
    {
        $order = $this->resolveOrder($token);
        if (!$order) {
            return response()->json(['message' => 'Payment link not found or expired.'], 404);
        }

        if ($order->payment_status === 'paid') {
            return response()->json(['confirmed' => true, 'message' => 'Order is already paid.']);
        }

        $validated = $request->validate([
            'reference' => 'required|string|max:100',
        ]);

        $reference = $validated['reference'];

        // Find the pending Paystack payment for this order
        $payment = Payment::where('order_id', $order->id)
            ->where('payment_method', 'card_paystack')
            ->whereIn('status', ['pending'])
            ->where('provider_reference', $reference)
            ->first();

        // Also try without reference match (in case reference differs slightly)
        if (!$payment) {
            $payment = Payment::where('order_id', $order->id)
                ->where('payment_method', 'card_paystack')
                ->whereIn('status', ['pending'])
                ->latest()
                ->first();
        }

        // Verify with Paystack API
        try {
            $config = $this->paystackConfig();
            if (!$config) {
                return response()->json(['message' => 'Payment gateway not configured.'], 503);
            }

            $response = Http::withToken($config['secret_key'])
                ->timeout(15)
                ->get("https://api.paystack.co/transaction/verify/{$reference}");

            if (!$response->successful()) {
                return response()->json(['confirmed' => false, 'message' => 'Could not verify payment with Paystack.'], 422);
            }

            $data   = $response->json()['data'] ?? [];
            $status = $data['status'] ?? '';

            if ($status !== 'success') {
                return response()->json(['confirmed' => false, 'message' => 'Payment not yet successful on Paystack.'], 422);
            }

            // ── Verify the transaction actually belongs to THIS order for the
            // right amount — a "success" status alone is not enough. Without this
            // a customer could replay one cheap reference across expensive orders.

            // Anti-replay: a reference can settle at most one order.
            $alreadyUsed = Payment::where('provider_reference', $reference)
                ->where('status', 'paid')
                ->where('order_id', '!=', $order->id)
                ->exists();
            if ($alreadyUsed) {
                return response()->json(['confirmed' => false, 'message' => 'This payment reference has already been used.'], 422);
            }

            // Reference must not be bound (via Paystack metadata) to a different order.
            $metaOrderId = $data['metadata']['order_id'] ?? null;
            if ($metaOrderId !== null && (int) $metaOrderId !== (int) $order->id) {
                return response()->json(['confirmed' => false, 'message' => 'This payment does not belong to this order.'], 422);
            }

            // Amount + currency must match the order. Paystack reports amount in the
            // minor unit (kobo/cents); our order total is in the major unit.
            $paidMinor = (int) round((float) ($data['amount'] ?? 0));
            // Compare against what this customer was actually ASKED to pay —
            // the pending payment raised at initiate — not the order total.
            // On a part-paid order those differ, and using the total rejected
            // a correct payment of the balance.
            $expectedMajor = $payment && $payment->amount !== null
                ? (float) $payment->amount
                : self::amountDue($order);
            $expectedMinor = (int) round($expectedMajor * 100);
            $currencyOk    = strtoupper((string) ($data['currency'] ?? '')) === strtoupper((string) $order->currency_code);
            if (!$currencyOk || $paidMinor < $expectedMinor) {
                return response()->json([
                    'confirmed' => false,
                    'message'   => 'Payment amount or currency does not match this order.',
                ], 422);
            }

            // Mark payment paid
            DB::transaction(function () use ($payment, $order, $reference, $data, $paidMinor) {
                if ($payment) {
                    $payment->update([
                        'status'             => 'paid',
                        'provider_reference' => $reference,
                        'paid_at'            => now(),
                    ]);
                } else {
                    // Webhook may not have created the payment yet — create it now
                    Payment::create([
                        'recorded_by' => null,   // customer on the public pay page / gateway (4D)
                        'order_id'           => $order->id,
                        'payment_method'     => 'card_paystack',
                        // What Paystack says actually arrived — the factual
                        // amount, not an assumption about the order total.
                        'amount'             => $paidMinor / 100,
                        'currency_code'      => $order->currency_code,
                        'status'             => 'paid',
                        'provider_reference' => $reference,
                        'paid_at'            => now(),
                        'tax_inclusive'      => $order->prices_include_tax ?? true,
                    ]);
                }

                $order->refresh();
                $order->syncPaymentStatus();
                $order->refresh();

                if ($order->payment_status === 'paid' && in_array($order->status, ['pending', 'processing'])) {
                    $order->update(['status' => 'confirmed']);
                }
            });

            $freshPayment = $payment ? $payment->fresh() : Payment::where('order_id', $order->id)->where('provider_reference', $reference)->first();

            // Quote-originated invoice? Issue the receipt + commit stock when fully
            // paid. No-op otherwise; best-effort (payment already committed above).
            if ($freshPayment) {
                try {
                    ReceiptService::onPaymentSettled($order->fresh(), $freshPayment, null);
                } catch (\Throwable $e) {
                    Log::warning('Receipt/commit after Paystack verify failed', ['order_id' => $order->id, 'error' => $e->getMessage()]);
                }
            }

            try {
                if ($freshPayment) {
                    NotificationService::paymentReceived(
                        $freshPayment->id,
                        $freshPayment->payment_number ?? (string) $freshPayment->id,
                        $order->id,
                        $order->order_number,
                        (float) $freshPayment->amount,
                        $order->currency_code,
                        'card_paystack'
                    );
                }
            } catch (\Exception) {}

            return response()->json(['confirmed' => true, 'message' => 'Payment confirmed successfully.']);

        } catch (\Exception $e) {
            Log::error('PublicPayment verifyPaystack error', ['order_id' => $order->id, 'error' => $e->getMessage()]);
            return response()->json(['confirmed' => false, 'message' => 'Verification failed. Please wait and try again.'], 500);
        }
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    /**
     * A dead order is not payable (Order::isPayable): the page and every
     * customer action that would START a payment answer 410 with a calm
     * message and the shop's contact.
     *
     * Looked up BEFORE the expiry check on purpose — voiding an invoice also
     * expires its link, and that customer should hear "this order was
     * cancelled", not "link not found".
     *
     * Deliberately NOT called by mpesaCallback (Safaricom reporting a push
     * the customer already approved), verifyPaystack (a card already
     * charged) or status (read-only): money that has moved is recorded and
     * flagged for a refund, never turned away (Services\Payments\LatePayment).
     */
    private function deadOrderRefusal(string $token): ?\Illuminate\Http\JsonResponse
    {
        $order = Order::where('payment_token', $token)->first();

        return $order ? \App\Support\PaymentGate::refuseCustomer($order) : null;
    }

    private function resolveOrder(string $token): ?Order
    {
        $order = Order::where('payment_token', $token)->first();

        if (!$order) return null;
        if ($this->isExpired($order)) return null;

        return $order;
    }

    private function isExpired(Order $order): bool
    {
        return $order->payment_token_expires_at
            && $order->payment_token_expires_at->isPast();
    }

    /** M-Pesa's credentials — the one source (Setup → Payment methods). */
    private function mpesaConfig(): ?array
    {
        return \App\Services\MpesaService::credentials();
    }

    private function paystackConfig(): ?array
    {
        // Primary: individual settings rows (written by PaymentMethodController)
        $secretKey = DB::table('settings')->where('key', 'paystack_secret_key')->value('value');
        if (!empty($secretKey)) {
            return ['secret_key' => $secretKey];
        }

        // Legacy: single JSON blob
        $raw = DB::table('settings')->where('key', 'paystack_config')->value('value');
        if ($raw) {
            $decoded = json_decode($raw, true);
            if (is_array($decoded) && !empty($decoded['secret_key'])) return $decoded;
        }

        // Final fallback: .env
        $key = config('services.paystack.secret_key');
        if (!$key) return null;
        return ['secret_key' => $key];
    }

    /**
     * What this customer still owes — and therefore what every rail must charge.
     *
     * The page has always SHOWN amount_due while every initiator charged
     * total_amount, so a customer who had paid a deposit was shown one number
     * and billed another. Deposits are routine here (there is a whole
     * Outstanding Balances screen for them), so this was reachable, not
     * theoretical.
     */
    private static function amountDue($order): float
    {
        // Settled money only, the one rule (Order::totalPaid): a bank proof
        // awaiting review is not yet paid.
        if ($order instanceof Order) {
            return round($order->outstandingBalance(), 2);
        }
        $paid = (float) \App\Support\SettledPayment::where(Payment::where('order_id', $order->id), 'payments')->sum(DB::raw(\App\Support\PaymentCredit::grossSql('payments')));

        return max(0, (float) $order->total_amount - $paid);
    }

    /**
     * The payment rails this customer may actually use: active, priced in the
     * order's currency, and operating in their country. ONE copy of this rule —
     * the public order page (PublicOrderController) renders the same list, and
     * a second copy would drift the moment a rail is gated.
     */
    public static function availableMethodsFor($order)
    {
        // "other" type methods are staff-only (manual record-keeping).
        // Customers only see: cash (if applicable), mpesa, card gateways, bank_transfer.
        $customerMethodTypes = ['cash', 'mobile_money', 'card', 'bank_transfer'];

        return DB::table('payment_methods')
            ->where('is_active', true)
            ->orderBy('sort_order')
            ->get()
            ->filter(function ($method) use ($order, $customerMethodTypes) {
                // Exclude "other" type — these are staff-only
                if ($method->type === 'other' || $method->code === 'other') return false;
                // Exclude cash — customers pay remotely, cash doesn't apply
                if ($method->type === 'cash' || $method->code === 'cash') return false;
                // A rail that doesn't operate in the customer's country is
                // noise at best (Mukuru only takes senders in specific
                // markets) — hide it rather than let the payment stall.
                if (!self::methodWorksForCustomer($method, $order)) return false;
                $supported = json_decode($method->supported_currencies ?? '[]', true);
                return empty($supported) || in_array($order->currency_code, $supported);
            })
            ->values()
            ->map(function ($m) {
                $config = json_decode($m->configuration ?? '{}', true) ?: [];
                return [
                    'id'          => $m->id,
                    'code'        => $m->code,
                    'name'        => $m->name,
                    'type'        => $m->type,
                    'provider'    => $m->provider,
                    'description' => $m->description,
                    // Manual/instructional methods (Mukuru, Western Union/MoneyGram,
                    // M-Pesa-to-number) carry pay-to details the customer follows
                    // before uploading proof. Null for gateway methods.
                    'instructions'=> $config['instructions'] ?? null,
                ];
            });
    }

    /**
     * Whether a payment rail actually operates where — and is worth offering
     * to — this customer. Two configuration keys, both E.164 dialing-prefix
     * lists: `sender_countries` is an ALLOWLIST (Mukuru: its send markets are
     * a specific list) and `excluded_sender_countries` is a BLOCKLIST
     * (Western Union: works nearly everywhere, but offering it to a Kenyan
     * alongside M-Pesa is noise — owner's rule, 2026-08-22). Methods with
     * neither key are ungated, and an order with no usable phone stays
     * ungated too: "we cannot place you" is not "it will not work there".
     */
    private static function methodWorksForCustomer(object $method, $order): bool
    {
        $config   = json_decode($method->configuration ?? '{}', true) ?: [];
        $allow    = $config['sender_countries'] ?? null;
        $deny     = $config['excluded_sender_countries'] ?? null;
        $hasAllow = is_array($allow) && $allow !== [];
        $hasDeny  = is_array($deny) && $deny !== [];
        if (!$hasAllow && !$hasDeny) {
            return true;
        }

        $e164 = self::customerE164($order->customer_phone ?? $order->user?->phone);
        if ($e164 === null) {
            return true;
        }

        // Blocklist first: a rail that works almost everywhere (Western
        // Union) names only where it should NOT be offered.
        if ($hasDeny) {
            foreach ($deny as $prefix) {
                if ($prefix !== '' && str_starts_with($e164, (string) $prefix)) {
                    return false;
                }
            }
        }

        if ($hasAllow) {
            foreach ($allow as $prefix) {
                if ($prefix !== '' && str_starts_with($e164, (string) $prefix)) {
                    return true;
                }
            }
            return false;
        }

        return true;
    }

    /**
     * PHP mirror of the DB's normalize_phone() — the 2026_08_22 definition
     * (letters reject, 00 international prefix, 0-led Kenyan form only at 10
     * digits). Keep the two in lockstep. Country dialing codes are prefix-free
     * (ITU E.164), so a startsWith against the allowlist cannot mis-match.
     */
    private static function customerE164(?string $raw): ?string
    {
        if ($raw === null || trim($raw) === '') {
            return null;
        }
        if (preg_match('/[A-Za-z]/', $raw)) {
            return null; // a note or a payment reference, not a phone
        }
        $hadPlus = str_starts_with(trim($raw), '+');
        $digits  = preg_replace('/\D+/', '', $raw);
        if (strlen($digits) < 9) {
            return null;
        }
        if ($hadPlus || str_starts_with($digits, '254')) {
            return '+' . $digits;
        }
        if (str_starts_with($digits, '00')) {
            return '+' . substr($digits, 2); // 0044… is +44…, never +2540044…
        }
        if (str_starts_with($digits, '0') && strlen($digits) === 10) {
            return '+254' . substr($digits, 1);
        }
        if (strlen($digits) === 9) {
            return '+254' . $digits;
        }
        return '+' . $digits;
    }
}
