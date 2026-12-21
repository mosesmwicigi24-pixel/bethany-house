<?php

namespace App\Http\Controllers\Api;

use App\Enums\DataScope;
use App\Http\Controllers\Controller;
use App\Models\Customer;
use App\Models\Order;
use App\Models\Product;
use App\Models\ProductVariant;
use App\Models\Quotation;
use App\Models\SalesDocument;
use App\Rules\SellableCurrencyRule;
use App\Services\ActivityLogService;
use App\Services\CurrencyPricing;
use App\Services\DataScopeResolver;
use App\Services\Documents\SalesDocumentRevisions;
use App\Services\QuotationService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

final class NeemaQuotationController extends Controller
{
    public function write(Request $request, string $key): JsonResponse
    {
        $input = $request->validate($this->identityRules() + [
            'expected_revision' => 'nullable|integer|min:0',
            'expected_draft_version' => 'nullable|integer|min:1',
            'outlet_id' => 'required|integer|exists:outlets,id',
            'currency' => ['required', 'string', 'size:3', new SellableCurrencyRule],
            'issue' => 'required|boolean',
            'fulfillment' => 'required|in:collection,requires_review',
            'items' => 'required|array|min:1|max:30',
            'items.*' => 'required|array:sku,quantity',
            'items.*.sku' => 'required|string|max:100|distinct:ignore_case',
            'items.*.quantity' => 'required|integer|min:1|max:10000',
        ]);
        abort_if($input['issue'] && $input['fulfillment'] !== 'collection', 422, 'Confirm collection before issuing.');
        $actor = $request->user();

        return DB::transaction(function () use ($input, $actor, $key) {
            $this->lockQuote($key);
            $customer = $this->verifiedCustomer($input);
            $outletId = (int) $input['outlet_id'];
            $scope = DataScopeResolver::for($actor, 'quotations.view');
            abort_if($scope === DataScope::None, 403);
            abort_if(in_array($scope, [DataScope::Own, DataScope::Outlet], true)
                && ! in_array($outletId, DataScopeResolver::outletIds($actor), true), 403);

            $quote = $this->boundQuote($key, $input, $actor->id);
            $fingerprint = hash('sha256', json_encode($input, JSON_THROW_ON_ERROR));
            if ($quote && $quote->neema_write_fingerprint === $fingerprint) {
                return $this->result($quote);
            }

            $document = $quote?->documents()->where('type', SalesDocument::QUOTATION)->first();
            abort_if($quote && ! in_array($quote->status, [Quotation::DRAFT, Quotation::SENT], true), 409);
            abort_if($quote && ((int) $quote->outlet_id !== $outletId || $quote->currency_code !== strtoupper($input['currency'])), 409);
            if ($document) {
                abort_if(! isset($input['expected_revision'])
                    || (int) $input['expected_revision'] !== (int) $document->revision, 409, 'Quote revision changed.');
            } elseif ($quote) {
                abort_if(! isset($input['expected_draft_version'])
                    || (int) $input['expected_draft_version'] !== (int) $quote->neema_draft_version, 409, 'Quote draft changed.');
            } else {
                abort_if(isset($input['expected_revision']) || isset($input['expected_draft_version']), 409, 'Quote does not exist.');
            }

            $lines = $this->catalogueLines($input['items'], strtoupper($input['currency']));
            if (! $quote) {
                $quote = new Quotation([
                    'status' => Quotation::DRAFT, 'source' => 'admin',
                    'currency_code' => strtoupper($input['currency']), 'outlet_id' => $outletId,
                    'customer_first_name' => mb_substr($customer->first_name ?? '', 0, 100),
                    'customer_last_name' => mb_substr($customer->last_name ?? '', 0, 100),
                    'user_id' => $customer->user_id,
                    'customer_phone' => $input['phone'], 'created_by' => $actor->id,
                    'served_by' => $actor->name, 'terms' => $input['fulfillment'] === 'collection'
                        ? 'Collection. Delivery is quoted separately.' : 'Delivery details to be reviewed.',
                ]);
                $quote->forceFill([
                    'neema_key' => $key, 'neema_conversation' => $input['conversation_id'],
                    'neema_person' => $input['person_id'], 'neema_customer_id' => $customer->id,
                ])->save();
                ActivityLogService::log('created', $quote, ['source' => 'neema']);
            }

            if ($document) {
                abort_unless($input['issue'], 409, 'An issued quote must remain issued.');
                abort_if($quote->quote_token_expires_at?->isPast(), 409, 'This quote has expired.');
                SalesDocumentRevisions::reviseQuotation($quote, function (Quotation $current) use ($lines) {
                    $current->items()->delete();
                    QuotationService::syncItemsAndTotals($current, $lines);
                }, 'Customer requested changes through Neema', $actor);
            } else {
                $quote->items()->delete();
                QuotationService::syncItemsAndTotals($quote, $lines);
                if ($input['issue']) {
                    $quote->update(['terms' => 'Collection. Delivery is quoted separately.']);
                    QuotationService::issue($quote, $actor->id);
                    ActivityLogService::log('issued', $quote->fresh(), ['source' => 'neema']);
                }
            }
            $quote->forceFill([
                'neema_write_fingerprint' => $fingerprint,
                'neema_draft_version' => (int) $quote->neema_draft_version + ($document ? 0 : 1),
            ])->save();
            return $this->result($quote->fresh());
        }, 3);
    }

    public function accept(Request $request, string $key): JsonResponse
    {
        $input = $request->validate($this->identityRules() + ['expected_revision' => 'required|integer|min:0']);
        return DB::transaction(function () use ($input, $request, $key) {
            $this->lockQuote($key);
            $this->verifiedCustomer($input);
            $quote = $this->boundQuote($key, $input, $request->user()->id) ?? abort(404);
            abort_unless(in_array($quote->status, [Quotation::SENT, Quotation::CONVERTED], true), 409);
            $result = QuotationService::convertToInvoice($quote, $request->user()->id, 14, (int) $input['expected_revision']);
            if (! $result['already']) {
                ActivityLogService::log('converted', $quote->fresh(), ['order_id' => $result['order']->id, 'source' => 'neema']);
            }
            return $this->result($quote->fresh());
        }, 3);
    }

    public function state(Request $request, string $key): JsonResponse
    {
        $input = $request->validate($this->identityRules());
        return DB::transaction(function () use ($input, $request, $key) {
            $this->lockQuote($key);
            $this->verifiedCustomer($input);
            return $this->result($this->boundQuote($key, $input, $request->user()->id) ?? abort(404));
        });
    }

    private function identityRules(): array
    {
        return [
            'conversation_id' => 'required|uuid',
            'person_id' => 'required|uuid',
            'phone' => ['required', 'string', 'regex:/^\+[1-9][0-9]{8,14}$/D'],
        ];
    }

    private function lockQuote(string $key): void
    {
        DB::select('select pg_advisory_xact_lock(hashtextextended(?, 0))', ['neema-quotation:' . strtolower($key)]);
    }

    private function verifiedCustomer(array $input): Customer
    {
        DB::select('select pg_advisory_xact_lock(hashtextextended(?, 0))', ['neema-phone:' . $input['phone']]);
        $linkedId = DB::table('neema_contact_links')->where('person_id', $input['person_id'])->value('customer_id');
        abort_unless($linkedId, 409, 'Link this customer in Hub first.');
        $phone = $input['phone'];
        $matches = Customer::withTrashed()->whereRaw(
            "(normalize_phone(phone) = ? OR ((phone LIKE '%/%' OR phone LIKE '%,%')
                AND EXISTS (SELECT 1 FROM regexp_split_to_table(phone, '[/,]') AS part
                    WHERE normalize_phone(part) = ?)))", [$phone, $phone]
        )->orderBy('id')->limit(2)->lockForUpdate()->get();
        abort_if($matches->count() > 1, 409, 'This phone is shared by multiple Hub customers.');
        $customer = $matches->first();
        abort_unless($customer && (int) $customer->id === (int) $linkedId
            && ! $customer->trashed() && $customer->status === 'active', 409, 'Hub contact could not be verified.');
        return $customer;
    }

    private function boundQuote(string $key, array $input, int $actorId): ?Quotation
    {
        $quote = Quotation::withoutViewerScope()->where('neema_key', $key)->lockForUpdate()->first();
        if ($quote) {
            abort_unless((int) $quote->created_by === $actorId
                && $quote->neema_conversation === strtolower($input['conversation_id'])
                && $quote->neema_person === strtolower($input['person_id'])
                && $quote->customer_phone === $input['phone']
                && Quotation::whereKey($quote->id)->exists(), 404);
        }
        return $quote;
    }

    private function catalogueLines(array $items, string $currency): array
    {
        $lines = [];
        foreach ($items as $index => $line) {
            $sku = trim($line['sku']);
            $variant = ProductVariant::where('sku', $sku)->where('is_active', true)->first();
            $simple = Product::published()->simple()->where('sku', $sku)->first();
            if ($variant && $simple) {
                throw ValidationException::withMessages(["items.$index.sku" => 'This SKU matches more than one catalogue item.']);
            }
            $product = $variant ? Product::published()->find($variant->product_id) : $simple;
            $price = $product ? CurrencyPricing::catalogue($product->id, $variant?->id, $currency) : null;
            if (! $product || ! $price || $price['effective_price'] <= 0) {
                throw ValidationException::withMessages(["items.$index.sku" => 'No active catalogue item with this SKU and currency.']);
            }
            $lines[] = [
                'sku' => $sku, 'quantity' => (int) $line['quantity'],
                'product_id' => $product->id, 'product_name' => $product->getTranslation()?->name ?? $product->sku,
                'product_variant_id' => $variant?->id, 'variant_name' => $variant?->variant_name,
                'unit_price' => $price['effective_price'],
            ];
        }
        return $lines;
    }

    private function result(Quotation $quote): JsonResponse
    {
        $doc = $quote->documents()->where('type', SalesDocument::QUOTATION)->first();
        $invoice = $quote->converted_order_id ? $quote->invoiceDocument()->first() : null;
        $order = $invoice && $invoice->status !== 'void' ? Order::find($quote->converted_order_id) : null;
        $receipts = $order ? SalesDocument::where('type', SalesDocument::RECEIPT)
            ->where('documentable_type', Order::class)->where('documentable_id', $order->id)
            ->where('status', 'issued')->orderBy('id')->pluck('number') : [];
        return response()->json([
            'quotation_id' => $quote->id, 'quote_number' => $quote->quote_number,
            'revision' => $doc?->revision, 'status' => $quote->status,
            'draft_version' => $doc ? null : (int) $quote->neema_draft_version,
            'currency' => $quote->currency_code, 'outlet_id' => $quote->outlet_id,
            'items' => $quote->items()->get(['sku', 'quantity']),
            'quote_token' => $quote->status === Quotation::SENT && ! $quote->quote_token_expires_at?->isPast()
                ? $quote->quote_token : null,
            'invoice_number' => $invoice?->number, 'invoice_status' => $invoice?->status,
            'pay_token' => $order && $invoice->status !== 'paid' && $order->isPayable() && ! $order->payment_token_expires_at?->isPast()
                ? $order->payment_token : null,
            'receipt_numbers' => $receipts,
            'receipt_url' => $order && $order->public_token && $invoice->status === 'paid' && count($receipts)
                ? \App\Services\PaymentLinkService::publicUrl($order) : null,
        ])->header('Cache-Control', 'no-store');
    }
}
