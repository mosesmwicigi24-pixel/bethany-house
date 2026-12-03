<?php

namespace App\Http\Controllers\Api;

use App\Enums\DataScope;
use App\Http\Controllers\Controller;
use App\Models\Order;
use App\Models\SalesDocument;
use App\Services\DataScopeResolver;
use App\Services\Documents\InvoiceVoid;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * Invoices — the middle of the quotation → invoice → receipt lifecycle. An invoice
 * is the INVOICE row in sales_documents (documentable = the Order it bills, parent
 * = the QUO it derives from). This surfaces them as their own section, each linked
 * back to its quotation and forward to its order.
 */
class InvoiceController extends Controller
{
    /**
     * Bound an invoice query to the caller's data scope.
     *
     * Scoped HERE, not with a global ViewerScope on SalesDocument: that model
     * is also the document LEDGER — ReceiptService and the quotation lifecycle
     * read it to derive the next document number, and a global scope under a
     * narrow session would silently compute wrong sequences. The invoice
     * SCREENS are the only reads that should follow the viewer, so only they
     * do. Own-scope keys on created_by — the user shown as "served by".
     */
    /**
     * The invoices this caller may see — the same answer as the orders they
     * may see, because an invoice IS its order's bill.
     *
     *   Own     invoices they issued (sales_documents.created_by)
     *   Outlet  invoices whose order sits at one of their outlets — the
     *           Order query below carries Order's ViewerScope, so the outlet
     *           rule is the one ViewerScope applies, not a copy of it
     *   None    nothing (no role of theirs grants orders.view)
     */
    private function scopeToViewer(Builder $query, Request $request): Builder
    {
        $scope = DataScopeResolver::for($request->user(), 'orders.view');

        match ($scope) {
            DataScope::All    => null,
            DataScope::Own    => $query->whereIn('created_by', $request->user()->teamIds()),
            DataScope::Outlet => $query->where('documentable_type', Order::class)
                ->whereIn('documentable_id', Order::query()->select('orders.id')),
            DataScope::None   => $query->whereRaw('1 = 0'),
        };

        return $query;
    }

    public function index(Request $request): JsonResponse
    {
        $request->validate(['start_date' => 'nullable|date_format:Y-m-d', 'end_date' => 'nullable|date_format:Y-m-d']);
        $perPage = min((int) $request->integer('per_page', 25), 100);

        $query = $this->scopeToViewer(
            SalesDocument::query(), $request
        )->where('type', SalesDocument::INVOICE)
            ->with([
                // documentable is a morphTo, so the creator has to be loaded
                // per type — Quotation has no such relation and a plain
                // 'documentable.creator' would blow up on one.
                'documentable' => fn ($m) => $m->morphWith([
                    Order::class => ['creator:id,first_name,last_name'],
                ]),
                'parent',
                'creator:id,first_name,last_name',
            ])
            ->latest('id');

        if ($request->filled('search')) {
            $s = trim((string) $request->string('search'));
            $like = \App\Support\CustomerSearch::contains($s);
            $contacts = \App\Support\SalesSearch::contactsAllowed($request->user(), 'orders.view', $s);
            $visible = \App\Support\SalesSearch::contactsVisible($request->user(), 'orders.view');
            if (!$contacts && \App\Support\SalesSearch::isContactTerm($s)) {
                $query->whereRaw('1 = 0');
            } else {
            $orders = \App\Support\SalesSearch::orders(Order::query()->select('orders.id'), $s, $request->user());
            $query->where(function (Builder $q) use ($like, $orders, $visible) {
                \App\Support\SalesSearch::matchText($q, 'sales_documents.number', $like, $visible);
                $q->orWhere(function (Builder $w) use ($orders) {
                        $w->where('sales_documents.documentable_type', Order::class)
                            ->whereIn('sales_documents.documentable_id', $orders);
                    });
            });
            }
        }
        if ($request->filled('start_date')) $query->whereDate('sales_documents.issued_at', '>=', $request->input('start_date'));
        if ($request->filled('end_date')) $query->whereDate('sales_documents.issued_at', '<=', $request->input('end_date'));
        // status = issued | paid | void (the document's own state).
        if ($request->filled('status')) {
            $query->where('status', $request->string('status'));
        }

        $docs = $query->paginate($perPage);

        $docs->getCollection()->transform(fn (SalesDocument $doc) => $this->present($doc));

        return response()->json($docs);
    }

    public function show(int $id, Request $request): JsonResponse
    {
        $doc = $this->scopeToViewer(SalesDocument::query(), $request)
            ->where('type', SalesDocument::INVOICE)
            ->with([
                'documentable' => fn ($m) => $m->morphWith([
                    Order::class => ['items', 'creator:id,first_name,last_name'],
                ]),
                'parent',
                'creator:id,first_name,last_name',
            ])
            ->findOrFail($id);

        return response()->json(['invoice' => $this->present($doc)]);
    }

    /**
     * POST /api/v1/admin/invoices/{id}/void — the super admin voids an
     * unpaid invoice: its order is cancelled (stock released), the invoice
     * and the quotation it came from are void. Super admin by role
     * (owner.only) and a fresh step-up, both on the route. The rules and the
     * refusals are App\Services\Documents\InvoiceVoid's.
     */
    public function void(Request $request, int $id): JsonResponse
    {
        $reason = trim((string) $request->validate([
            'reason' => 'required|string|min:5|max:500',
        ])['reason']);

        // The invoice must be one this caller may see (always, for the super admin).
        $this->scopeToViewer(SalesDocument::query(), $request)
            ->where('type', SalesDocument::INVOICE)->findOrFail($id);

        $result = InvoiceVoid::void($id, $reason, $request->user());

        $invoice   = $result['invoice'];
        $order     = $result['order'];
        $quotation = $result['quotation'];

        return response()->json([
            'message' => "Invoice {$invoice->number} voided. Order {$order->order_number} cancelled and its stock released"
                . ($quotation ? "; quotation {$quotation->quote_number} voided." : '.'),
            'invoice' => $this->present($invoice->load([
                'documentable' => fn ($m) => $m->morphWith([Order::class => ['creator:id,first_name,last_name']]),
                'parent',
                'creator:id,first_name,last_name',
            ])),
        ]);
    }

    /** Flatten an invoice document into a row with its order + quotation links. */
    private function present(SalesDocument $doc): array
    {
        $order = $doc->documentable instanceof Order ? $doc->documentable : null;
        $customer = $order
            ? trim(($order->customer_first_name ?? '') . ' ' . ($order->customer_last_name ?? ''))
            : null;

        return [
            'id'             => $doc->id,
            'invoice_number' => $doc->number,
            'revision'       => (int) $doc->revision,
            'issued_at'      => optional($doc->issued_at)->toIso8601String(),
            'due_date'       => optional($doc->due_date)->toDateString(),
            'amount'         => (float) $doc->amount,
            'currency_code'  => $doc->currency_code,
            'doc_status'     => $doc->status,   // issued | paid | void
            'order'          => $order ? [
                'id'             => $order->id,
                'order_number'   => $order->order_number,
                'status'         => $order->status,
                'payment_status' => $order->payment_status,   // pending | partial | paid …
                // No pay-link for a dead order (Order::isPayable) — the console
                // hides the button; the null makes sure nothing can copy one.
                'pay_token'      => $order->isPayable() ? $order->payment_token : null,
                'payable'        => $order->isPayable(),
            ] : null,
            'customer_name'  => $customer ?: null,
            // Who issued it. Falls back to whoever raised the underlying order
            // for documents created before created_by was recorded on them.
            'served_by'      => $doc->creator?->name ?: ($order?->creator?->name ?: null),
            'quotation'      => $doc->parent ? [
                'number'          => $doc->parent->number,
                'quotation_id'    => $doc->parent->documentable_id,
                'sales_doc_id'    => $doc->parent->id,
            ] : null,
        ];
    }
}
