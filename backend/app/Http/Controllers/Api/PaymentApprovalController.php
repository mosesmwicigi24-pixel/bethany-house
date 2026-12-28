<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Order;
use App\Models\Payment;
use App\Services\ActivityLogService;
use App\Services\NotificationService;
use App\Services\ReceiptService;
use App\Support\MakerChecker;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use App\Support\ServerError;

/**
 * Phase 5 - International Payment Approval
 *
 * Handles:
 *   POST   /admin/payments/{id}/upload-proof    Upload proof-of-payment file
 *   POST   /admin/payments/{id}/approve         Admin approves a payment
 *   POST   /admin/payments/{id}/reject          Admin rejects a payment (back to pending_review on re-upload)
 *   GET    /admin/payments/pending-approval      List all payments awaiting approval (admin inbox)
 *   GET    /admin/payments/{id}/proof            Serve proof file via signed URL
 */
class PaymentApprovalController extends Controller
{
    use \App\Http\Controllers\Api\Concerns\ConstrainsRawQueriesToViewer;

    // Allowed proof file types
    const ALLOWED_MIME_TYPES = [
        'application/pdf',
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
    ];

    const MAX_FILE_SIZE_KB = 10240; // 10 MB

    // =========================================================================
    // GET /admin/payments/pending-approval
    //
    // Admin inbox: all payments with requires_approval=true and
    // approval_status = pending_review, ordered oldest first.
    // =========================================================================

    public function pendingApprovals(Request $request)
    {
        $query = DB::table('payments as p')
            ->join('orders as o', 'p.order_id', '=', 'o.id')
            ->where('p.requires_approval', true)
            ->where('p.approval_status', 'pending_review');

        // A raw query builder does NOT pick up Eloquent global scopes, so the
        // ViewerScope on Order never reaches this list — it has to be applied
        // by hand. Without it a cashier scoped to their own sales still reads
        // every pending payment in the group, with the customer names and
        // amounts attached.
        $this->constrainToViewer($query, $request->user(), 'o');
        $this->requireOrderVisibility($query, $request->user());

        if ($request->filled('search')) {
            $s = $request->search;
            $query->where(function ($q) use ($s) {
                $q->where('o.order_number', 'ILIKE', "%{$s}%")
                  ->orWhere('o.customer_first_name', 'ILIKE', "%{$s}%")
                  ->orWhere('o.customer_last_name',  'ILIKE', "%{$s}%")
                  ->orWhere('o.customer_email',      'ILIKE', "%{$s}%")
                  ->orWhere('u.first_name',           'ILIKE', "%{$s}%")
                  ->orWhere('u.last_name',            'ILIKE', "%{$s}%")
                  ->orWhere('u.email',                'ILIKE', "%{$s}%");
            });
        }

        $payments = $query
            ->leftJoin('users as u', 'u.id', '=', 'o.user_id')
            ->orderBy('p.created_at', 'desc')
            ->select(
                'p.id',
                'p.payment_number',
                'p.payment_method',
                'p.amount',
                'p.currency_code',
                'p.proof_of_payment_path',
                'p.proof_uploaded_at',
                'p.approval_status',
                'p.requires_approval',
                'p.created_at',
                'o.id as order_id',
                'o.order_number',
                DB::raw("COALESCE(NULLIF(TRIM(COALESCE(o.customer_first_name,'') || ' ' || COALESCE(o.customer_last_name,'')), ''), NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), ''), o.customer_email, u.email, 'Unknown Customer') as customer_name"),
                DB::raw("COALESCE(o.customer_email, u.email) as customer_email"),
                DB::raw("COALESCE(o.customer_phone, u.phone) as customer_phone"),
                'o.customer_country_code',
                'o.order_type',
                'o.total_amount as order_total',
            )
            ->paginate((int) $request->get('per_page', 20));

        // Attach signed proof URLs
        $payments->getCollection()->transform(function ($p) {
            $p->proof_url = $p->proof_of_payment_path
                ? $this->buildProofUrl($p->id)
                : null;
            $p->waiting_hours = $p->created_at
                ? round((time() - strtotime($p->created_at)) / 3600, 1)
                : null;
            return $p;
        });

        // Scoped like the list above. An unbounded badge reading "47 pending"
        // over a list showing two is both confusing and a small leak of the
        // group's volume.
        $totalQuery = DB::table('payments as p')
            ->join('orders as o', 'p.order_id', '=', 'o.id')
            ->where('p.requires_approval', true)
            ->where('p.approval_status', 'pending_review');
        $this->constrainToViewer($totalQuery, $request->user(), 'o');
        $this->requireOrderVisibility($totalQuery, $request->user());
        $total = $totalQuery->count();

        return response()->json([
            'data'          => $payments->items(),
            'meta'          => [
                'current_page' => $payments->currentPage(),
                'last_page'    => $payments->lastPage(),
                'total'        => $payments->total(),
            ],
            'pending_count' => $total,
        ]);
    }

    /**
     * constrainToViewer narrows by the caller's data scope — but the scope
     * resolver answers "all" when NO role grants orders.view, so a role with
     * payments.view and no orders.view at all (procurement) would see every
     * pending payment. Without orders.view the inbox is empty.
     */
    private function requireOrderVisibility(\Illuminate\Database\Query\Builder $query, $user): void
    {
        if (!$user || !$user->can('orders.view')) {
            $query->whereRaw('1 = 0');
        }
    }

    // =========================================================================
    // POST /admin/payments/{id}/upload-proof
    //
    // Staff uploads a proof-of-payment file (PDF / image, max 10 MB).
    // Sets approval_status = 'pending_review' and notifies admins.
    // Can be called multiple times (e.g. after rejection, to re-upload).
    // =========================================================================

    public function uploadProof(Request $request, $id)
    {
        $request->validate([
            'proof' => [
                'required',
                'file',
                'max:' . self::MAX_FILE_SIZE_KB,
                'mimetypes:' . implode(',', self::ALLOWED_MIME_TYPES),
            ],
        ]);

        $payment = Payment::with('order')->findOrFail($id);

        // Allow re-upload if pending or pending_review; block only if fully approved
        if ($payment->approval_status === 'approved') {
            return response()->json([
                'message' => 'This payment has already been approved. No further proof uploads are needed.',
                'hint'    => 'If you need to dispute this payment, please contact an administrator.',
            ], 422);
        }

        // If payment doesn't require approval, don't accept proof uploads
        if (!$payment->requires_approval) {
            return response()->json([
                'message' => 'This payment does not require proof of payment upload.',
            ], 422);
        }

        $file      = $request->file('proof');
        $extension = $file->getClientOriginalExtension();
        $year      = now()->year;
        $month     = now()->format('m');
        $filename  = Str::uuid() . '.' . $extension;
        $path      = "proofs/{$year}/{$month}/{$filename}";

        // Store in the private disk (not publicly accessible)
        Storage::disk('local')->put($path, file_get_contents($file->getRealPath()));

        // If there was a previous proof, delete it to save space
        if ($payment->proof_of_payment_path) {
            Storage::disk('local')->delete($payment->proof_of_payment_path);
        }

        $payment->update([
            'proof_of_payment_path' => $path,
            'proof_uploaded_at'     => now(),
            'requires_approval'     => true,
            'approval_status'       => 'pending_review',
            // Keep status as 'paid' on the payment record - it only becomes
            // effective after admin approval. The order payment_status is
            // NOT advanced to 'paid' yet.
        ]);

        // Notify admins that proof needs review (guard-safe: catch RoleDoesNotExist)
        //
        // The order is resolved WITHOUT the viewer scope on purpose. This is
        // the system telling administrators that proof arrived, not the
        // uploader reading an order — and a cashier scoped to their own sales
        // may legitimately upload proof against a colleague's payment. Left as
        // $payment->order, that relation returns null for them and the
        // dereference below throws \Error, which the catch does not cover: the
        // proof would already be saved and the caller would still see a 500.
        $order = \App\Models\Order::withoutViewerScope()->find($payment->order_id);

        try {
            if ($order) {
                NotificationService::paymentProofSubmitted(
                    $payment->id,
                    $payment->payment_number,
                    $order->order_number,
                    $order->id
                );
            }
        } catch (\Spatie\Permission\Exceptions\RoleDoesNotExist $e) {
            // Role guard mismatch - notifications are non-critical, continue anyway
            \Illuminate\Support\Facades\Log::warning('NotificationService: role not found - ' . $e->getMessage());
        }

        try {
            ActivityLogService::log('payment_proof_uploaded', $payment->order, [
                'payment_id'     => $payment->id,
                'payment_number' => $payment->payment_number ?? null,
                'amount'         => (float) $payment->amount,
                'currency'       => $payment->currency_code,
                'method'         => $payment->payment_method,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message'           => 'Proof uploaded. Awaiting admin approval.',
            'payment_id'        => $payment->id,
            'approval_status'   => 'pending_review',
            'proof_url'         => $this->buildProofUrl($payment->id),
        ]);
    }

    // =========================================================================
    // POST /admin/payments/{id}/approve
    //
    // Admin approves the payment. Marks the payment as fully effective,
    // re-syncs the order's payment_status, and unblocks receipt generation.
    // =========================================================================

    public function approve(Request $request, $id)
    {
        $validated = $request->validate([
            'notes' => 'nullable|string|max:1000',
            'receipt_reference' => 'nullable|string|max:100',
        ]);

        $payment = Payment::with('order')->findOrFail($id);

        if (!$payment->requires_approval) {
            return response()->json(['message' => 'This payment does not require approval.'], 422);
        }

        if ($payment->approval_status === 'approved') {
            return response()->json(['message' => 'Payment is already approved.'], 422);
        }

        // Maker ≠ checker (role hardening Phase 1B): whoever recorded the
        // payment does not approve it. The recorder is payments.recorded_by,
        // stamped by every creation path since 4D (null for the public pay
        // page and webhooks — no staff member recorded those).
        //
        // Rows from before the column, until the owner-approved backfill
        // (2026_10_03_480003) fills them, fall back to the audit trail's
        // 'created' entry, as Phase 1B did. That fallback still FAILS OPEN when
        // the entry is missing too; it never blocks the wrong person.
        $recordedBy = $payment->recorded_by ?? DB::table('activity_log')
            ->where('subject_type', Payment::class)
            ->where('subject_id', $payment->id)
            ->where('event', 'created')
            ->where('causer_type', \App\Models\User::class)
            ->orderBy('id')
            ->value('causer_id');
        MakerChecker::assertNotMaker($request->user(), 'payment.approve', $payment, $recordedBy);

        // Proof of payment is encouraged but not required — the admin may approve
        // without it at their own discretion (e.g. verbal/in-person confirmation).
        $approvedWithoutProof = empty($payment->proof_of_payment_path);

        DB::beginTransaction();
        try {
            // Match public manual initiation's order lock. No credit can race
            // a retry into a second pending payment for the same balance.
            Order::withoutViewerScope()->whereKey($payment->order_id)->lockForUpdate()->firstOrFail();
            $payment = Payment::with('order')->whereKey($payment->id)->lockForUpdate()->firstOrFail();
            if ($payment->approval_status === 'approved') {
                DB::rollBack();
                return response()->json(['message' => 'Payment is already approved.'], 422);
            }
            $receiptUpdate = [];
            if ($payment->payment_method === 'wu_moneygram') {
                $stored = \App\Support\MoneyGramReceipt::normalize(
                    $payment->provider_reference) ?: \App\Support\MoneyGramReceipt::normalize($payment->provider_transaction_id);
                $given = \App\Support\MoneyGramReceipt::normalize($validated['receipt_reference'] ?? null);
                $receipt = $given ?: $stored;
                if (!\App\Support\MoneyGramReceipt::valid($receipt)) {
                    DB::rollBack();
                    return response()->json(['message' => 'Enter the verified MoneyGram or Western Union transfer reference.',
                        'code' => 'TRANSFER_REFERENCE_REQUIRED'], 422);
                }
                if ($stored && $given && $stored !== $given) {
                    DB::rollBack();
                    return response()->json(['message' => 'The reference differs from the recorded transfer. Review the payment before approval.'], 422);
                }
                if (\App\Support\MoneyGramReceipt::alreadySettled($receipt, $payment->id)) {
                    DB::rollBack();
                    return response()->json(['message' => 'This transfer reference has already been credited. Check the original payment before proceeding.',
                        'code' => 'DUPLICATE_TRANSFER_RECEIPT'], 409);
                }
                $receiptUpdate['provider_reference'] = $receipt;
            }
            $payment->update($receiptUpdate + [
                'approval_status' => 'approved',
                'approved_by'     => $request->user()->id,
                'approved_at'     => now(),
                'approval_notes'  => $validated['notes'] ?? null,
                'status'          => 'paid',
                'paid_at'         => now(),
            ]);

            // Re-sync order payment_status based on all payments now being approved
            $order = $payment->order;
            $order->refresh();

            // Check if ANY remaining payments are still pending approval
            $stillPendingApproval = DB::table('payments')
                ->where('order_id', $order->id)
                ->where('requires_approval', true)
                ->where('approval_status', 'pending_review')
                ->exists();

            if (!$stillPendingApproval) {
                // All approval-required payments are now approved - re-sync properly
                $order->syncPaymentStatus();
                $order->refresh();

                // Quote-originated invoice? Issue a receipt for the approved
                // payment and commit reserved stock once fully paid. No-op
                // otherwise; best-effort so a receipt hiccup can't undo approval.
                try {
                    ReceiptService::onPaymentSettled($order, $payment, $request->user()->id);
                } catch (\Throwable $e) {
                    Log::warning('Receipt/commit after payment approval failed', ['order_id' => $order->id, 'error' => $e->getMessage()]);
                }

                // Advance order status now that the payment block is lifted.
                // Payment approval means money is confirmed - NOT that fulfilment
                // is done. Advance to 'confirmed' so staff can proceed to ship/fulfil.
                // 'completed' is reserved for explicit staff action after delivery.
                //
                // NEVER for a dead order: approving the proof of money sent
                // before a cancel used to set a cancelled order back to
                // 'confirmed' — reviving it, and its sale, off a refund-owed
                // payment. The money is recorded and flagged (LatePayment);
                // the order stays as it is. (The elseif's own status list
                // already leaves dead orders alone.)
                if ($order->isPayable() && in_array($order->payment_status, ['paid'])) {
                    // Fully paid and all approvals cleared → confirmed (ready to fulfil)
                    $order->update([
                        'status'       => 'confirmed',
                        'completed_at' => null,
                    ]);
                } elseif (in_array($order->status, ['pending', 'processing'])) {
                    // Partially paid or deposit → keep processing
                    $order->update(['status' => 'processing']);
                }
            }

            // Append note to order
            $note = "Payment {$payment->payment_number} approved by " . $request->user()->first_name . '.';
            // notes is optional (nullable): absent, it is not a key at all —
            // reading it bare was an "Undefined array key" 500 that rolled the
            // whole approval back (4D).
            if (!empty($validated['notes'])) {
                $note .= ' Note: ' . $validated['notes'];
            }
            $order->update(['notes' => ($order->notes ? $order->notes . "\n\n" : '') . $note]);

            DB::commit();

            // Notify the staff member who recorded the payment that it has been approved
            // (they can now generate the receipt). Use the order's created_by or cashier.
            $notifyUserId = $order->created_by ?? $order->cashier_id ?? null;
            NotificationService::paymentApproved(
                $payment->id,
                $payment->payment_number,
                $order->id,
                $order->order_number,
                $notifyUserId
            );

            ActivityLogService::log('payment_approved', $order, [
                'payment_id'            => $payment->id,
                'payment_number'        => $payment->payment_number ?? null,
                'amount'                => (float) $payment->amount,
                'currency'              => $order->currency_code,
                'method'                => $payment->payment_method,
                'notes'                 => $validated['notes'] ?? null,
                'approved_without_proof'=> $approvedWithoutProof,
                'new_order_status'      => $order->fresh()->status,
            ]);

            return response()->json([
                'message'        => $order->isPayable()
                    ? 'Payment approved.'
                    : \App\Support\PaymentGate::lateMessage($order),
                'payment_status' => $order->fresh()->payment_status,
                'received_after_cancel' => $payment->fresh()->received_after_cancel_at !== null,
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to approve payment.');
        }
    }

    // =========================================================================
    // POST /admin/payments/{id}/reject
    //
    // Admin rejects the payment proof. Sets approval_status = 'rejected'.
    // Staff can re-upload a new proof which resets status to pending_review.
    // =========================================================================

    public function reject(Request $request, $id)
    {
        $validated = $request->validate([
            'notes' => 'required|string|max:1000',
        ]);

        $payment = Payment::with('order')->findOrFail($id);

        if (!$payment->requires_approval) {
            return response()->json(['message' => 'This payment does not require approval.'], 422);
        }

        if ($payment->approval_status === 'approved') {
            return response()->json(['message' => 'Cannot reject an already approved payment.'], 422);
        }

        DB::beginTransaction();
        try {
            $payment->update([
                'approval_status' => 'rejected',
                'approved_by'     => $request->user()->id,
                'approved_at'     => now(),
                'approval_notes'  => $validated['notes'],
                'status'          => 'pending', // revert payment status
            ]);

            // Append rejection note to order
            $note = "Payment {$payment->payment_number} proof rejected. Reason: " . $validated['notes'];
            $payment->order->update([
                'notes' => ($payment->order->notes ? $payment->order->notes . "\n\n" : '') . $note,
            ]);

            ActivityLogService::log('payment_rejected', $payment->order, [
                'payment_id'     => $payment->id,
                'payment_number' => $payment->payment_number ?? null,
                'amount'         => (float) $payment->amount,
                'currency'       => $payment->order->currency_code,
                'method'         => $payment->payment_method,
                'reason'         => $validated['notes'],
            ]);

            DB::commit();

            // Notify the staff member who uploaded the proof that it was rejected
            $notifyUserId = $payment->order->created_by ?? $payment->order->cashier_id ?? null;
            NotificationService::paymentRejected(
                $payment->id,
                $payment->payment_number,
                $payment->order->id,
                $payment->order->order_number,
                $notifyUserId,
                $validated['notes']
            );

            return response()->json([
                'message' => 'Payment proof rejected. Staff has been notified to re-upload.',
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to reject payment.');
        }
    }

    // =========================================================================
    // GET /admin/payments/{id}/proof
    //
    // Issues a signed link to the proof, valid ≤5 minutes (App\Support\SignedFiles),
    // after the order-visibility check below.
    // =========================================================================

    public function serveProof($id)
    {
        $payment = Payment::findOrFail($id);

        // A proof is a customer's bank slip or M-Pesa screenshot. It is
        // served only to someone who could open the order it pays for —
        // payments.view alone reaches every cashier and both procurement
        // roles. 404, so a guessed id says nothing.
        if (!$payment->order_id
            || !\App\Services\RecordVisibility::canView(request()->user(), \App\Models\Order::class, (int) $payment->order_id)) {
            return response()->json(['message' => 'Not found.'], 404);
        }

        if (!$payment->proof_of_payment_path) {
            return response()->json(['message' => 'No proof of payment on file.'], 404);
        }

        if (!Storage::disk('local')->exists($payment->proof_of_payment_path)) {
            return response()->json(['message' => 'Proof file not found on storage.'], 404);
        }

        // A signed link valid ≤5 minutes, not the bytes (4D): the check above
        // is the issuer's whole job; the file route trusts only the signature.
        return \App\Support\SignedFiles::issue(request(), 'files.payment-proof',
            ['payment' => $payment->id], basename($payment->proof_of_payment_path));
    }

    // =========================================================================
    // GET /admin/payments/cash-report
    //
    // Returns all cash payments within a date range for daily reconciliation.
    // Filterable by outlet_id and date range (defaults to today).
    // =========================================================================

    public function cashReport(Request $request)
    {
        $validated = $request->validate([
            'start_date' => 'nullable|date',
            'end_date'   => 'nullable|date',
            'outlet_id'  => 'nullable|integer|exists:outlets,id',
        ]);

        $start = isset($validated['start_date'])
            ? \Carbon\Carbon::parse($validated['start_date'])->startOfDay()
            : now()->startOfDay();

        $end = isset($validated['end_date'])
            ? \Carbon\Carbon::parse($validated['end_date'])->endOfDay()
            : now()->endOfDay();

        $query = DB::table('payments as p')
            ->join('orders as o', 'p.order_id', '=', 'o.id')
            ->leftJoin('outlets as out', 'o.outlet_id', '=', 'out.id')
            ->leftJoin('users as u', 'u.id', '=', 'o.user_id')
            ->where('p.payment_method', 'cash')
            ->tap(fn ($q) => \App\Support\SettledPayment::where($q, 'p'))
            ->whereBetween(DB::raw('COALESCE(p.paid_at, p.created_at)'), [$start, $end]);

        if (!empty($validated['outlet_id'])) {
            $query->where('o.outlet_id', $validated['outlet_id']);
        }

        $payments = $query
            ->orderBy('p.created_at', 'asc')
            ->select(
                'p.id',
                'p.payment_number',
                'p.amount',
                'p.refund_amount',
                'p.currency_code',
                'p.reporting_rate_to_kes',
                'p.cash_received',
                'p.change_given',
                'p.created_at as paid_at',
                'o.id as order_id',
                'o.order_number',
                'o.outlet_id',
                'out.name as outlet_name',
                DB::raw("COALESCE(NULLIF(TRIM(COALESCE(o.customer_first_name,'') || ' ' || COALESCE(o.customer_last_name,'')), ''), o.customer_email, u.email, 'Walk-in') as customer_name"),
                DB::raw("COALESCE(o.customer_phone, u.phone) as customer_phone"),
                'o.total_amount as order_total',
            )
            ->get();

        // Cash in more than one currency is kept apart (Step 5): a KES total
        // at each payment's reporting rate, and each currency's own figure.
        // It used to add every currency together and label the sum with
        // whichever currency the first row happened to be in.
        $net   = $payments->map(fn ($p) => ['amount' => (float) $p->amount - (float) ($p->refund_amount ?? 0), 'currency_code' => $p->currency_code, 'reporting_rate_to_kes' => $p->reporting_rate_to_kes]);
        $money = \App\Support\MoneyByCurrency::of($net, 'amount', 'currency_code', 'reporting_rate_to_kes');
        $summary = [
            'total_cash_collected' => $money['kes_total'],
            'by_currency'          => $money['by_currency'],
            'unconverted'          => $money['unconverted'],
            'basis'                => 'KES at the reporting rate, net of refunds',
            'total_change_given'   => round($payments->sum('change_given'), 2),
            'transaction_count'    => $payments->count(),
            'currency_code'        => 'KES',
            'start_date'           => $start->toDateString(),
            'end_date'             => $end->toDateString(),
        ];

        return response()->json([
            'summary'  => $summary,
            'payments' => $payments,
        ]);
    }

    // =========================================================================
    // Private helpers
    // =========================================================================

    private function buildProofUrl(int $paymentId): string
    {
        return url("/api/v1/admin/payments/{$paymentId}/proof");
    }
}