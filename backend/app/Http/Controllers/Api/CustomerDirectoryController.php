<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Customer;
use App\Services\ActivityLogService;
use App\Support\CountryInference;
use App\Support\CustomerDirectory;
use App\Support\CustomerSearch;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;

final class CustomerDirectoryController extends Controller
{
    public function index(Request $request)
    {
        abort_unless(CustomerDirectory::availableTo($request->user()), 403);
        $input = $request->validate([
            'purchase' => 'nullable|in:purchased,enquiry',
            'source' => 'nullable|in:saved,registered,walk-in,web,chat,whatsapp,messenger,instagram,facebook,tiktok,quotation',
            'search' => 'nullable|string|max:200',
            'sort' => 'nullable|in:newest,oldest,name_asc,name_desc',
            'per_page' => 'nullable|integer|min:1|max:100',
            'page' => 'nullable|integer|min:1',
        ]);
        // A sync or order update must not change the total between the facet,
        // page-count and page-row queries. The live PostgreSQL request reads one
        // consistent snapshot. A caller already in a transaction owns its scope.
        return DB::transaction(function () use ($request, $input) {
            if (DB::transactionLevel() === 1) {
                DB::statement('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
                // PostgreSQL's JIT compilation dominates this short, multi-source read.
                // Limit the setting to this request's transaction.
                DB::statement('SET LOCAL jit = off');
            }
            $query = CustomerDirectory::query();
            $searching = $request->filled('search');
            if ($searching) {
                $term = CustomerSearch::term($input['search'], 'search');
                $like = CustomerSearch::contains($term);
                $query->where(function ($q) use ($like, $term) {
                    $q->where('name', 'ILIKE', $like)->orWhere('email', 'ILIKE', $like)
                        ->orWhere('phone', 'ILIKE', $like)
                        ->orWhereRaw("EXISTS (SELECT 1 FROM jsonb_array_elements(customer_records) AS record WHERE record->>'name' ILIKE ? OR record->>'id' = ?)", [$like, $term]);
                    if ($phone = CustomerSearch::wholePhone($term)) {
                        $q->orWhereRaw('phone = normalize_phone(?)', [$phone]);
                    }
                });
            }
            if (!empty($input['source'])) {
                if ($input['source'] === 'chat') {
                    $query->whereRaw("EXISTS (SELECT 1 FROM jsonb_array_elements_text(sources) AS channel WHERE channel IN ('chat','whatsapp','messenger','instagram','facebook','tiktok'))");
                } else {
                    $query->whereRaw('sources @> ?::jsonb', [json_encode([$input['source']], JSON_THROW_ON_ERROR)]);
                }
            }
            $summary = (clone $query)->selectRaw('COUNT(*) AS total, COUNT(*) FILTER (WHERE purchases > 0) AS purchased, COUNT(*) FILTER (WHERE purchases = 0) AS enquiry')->first();
            if (($input['purchase'] ?? null) === 'purchased') {
                $query->where('purchases', '>', 0);
            } elseif (($input['purchase'] ?? null) === 'enquiry') {
                $query->where('purchases', 0);
            }
            match ($input['sort'] ?? 'newest') {
                'oldest' => $query->orderByRaw('first_seen ASC NULLS LAST'),
                'name_asc' => $query->orderByRaw('name ASC NULLS LAST'),
                'name_desc' => $query->orderByRaw('name DESC NULLS LAST'),
                default => $query->orderByRaw('last_seen DESC NULLS LAST'),
            };
            $perPage = min($input['per_page'] ?? 25, $searching ? CustomerSearch::MAX_RESULTS : 100);
            $page = $query->orderBy('directory_key')->paginate($perPage);
            $page->getCollection()->transform(function ($row) {
                $row->purchases = (int) $row->purchases;
                $row->customer_count = (int) $row->customer_count;
                $row->neema_people = (int) $row->neema_people;
                $row->sources = json_decode($row->sources, true, 512, JSON_THROW_ON_ERROR);
                $row->customer_records = json_decode($row->customer_records, true, 512, JSON_THROW_ON_ERROR);
                $row->country_code = $row->phone ? CountryInference::fromPhone($row->phone) : null;
                // A bare shared country code (e.g. +1 or +7) is insufficient to infer a flag.
                if ($row->phone && preg_match('/^\+[17]/', $row->phone)) {
                    $row->country_code = null;
                }
                // A shared number is a directory grouping, not a verified customer identity.
                if ($row->shared_phone) {
                    $row->name = null;
                    $row->email = null;
                }
                return $row;
            });
            $sync = DB::table('neema_directory_sync_state')->where('id', 1)->first(['synced_at', 'contact_count']);
            return response()->json([...$page->toArray(), 'summary' => array_map('intval', (array) $summary), 'neema_sync' => $sync])->header('Cache-Control', 'no-store');
        });
    }

    /** Explicitly create a phone-only customer profile; never create a login or send mail. */
    public function createProfile(Request $request)
    {
        abort_unless(CustomerDirectory::availableTo($request->user()) && $request->user()->can('customers.create'), 403);
        $input = $request->validate([
            'phone' => ['required', 'regex:/^\+[1-9][0-9]{6,14}$/D'],
            'first_name' => 'required|string|max:100',
            'last_name' => 'nullable|string|max:100',
        ]);
        return DB::transaction(function () use ($input) {
            $phone = $input['phone'];
            DB::select('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ['neema-phone:' . $phone]);
            $row = CustomerDirectory::query()->where('phone', $phone)->first();
            abort_if(!$row || $row->shared_phone || $row->archived_phone, 409, 'This number needs identity review before a customer profile can be created.');
            $candidates = Customer::withTrashed()->where(function ($q) use ($phone) {
                $q->whereRaw("EXISTS (SELECT 1 FROM regexp_split_to_table(customers.phone, '[/,]') part WHERE normalize_phone(part) = ?)", [$phone])
                    ->orWhereHas('user', fn ($user) => $user->whereRaw("EXISTS (SELECT 1 FROM regexp_split_to_table(users.phone, '[/,]') part WHERE normalize_phone(part) = ?)", [$phone]));
            })->orderBy('id')->limit(2)->lockForUpdate()->get();
            abort_if($candidates->count() > 1, 409, 'This phone belongs to more than one customer record.');
            if ($existing = $candidates->first()) {
                abort_if($existing->trashed() || $existing->status !== 'active', 409, 'The existing customer record needs staff review.');
                return response()->json(['customer_id' => $existing->id, 'created' => false]);
            }
            $unlinkedAccount = DB::table('users')->where('user_type', 'customer')->whereNull('deleted_at')
                ->whereRaw("EXISTS (SELECT 1 FROM regexp_split_to_table(users.phone, '[/,]') part WHERE normalize_phone(part) = ?)", [$phone])
                ->exists();
            abort_if($unlinkedAccount, 409, 'A portal account already holds this phone. Review the account before creating another customer profile.');
            $customer = Customer::create([
                'first_name' => trim($input['first_name']), 'last_name' => trim($input['last_name'] ?? ''),
                'phone' => $phone, 'status' => 'active', 'wa_marketing_opt_out' => true,
            ]);
            ActivityLogService::log('customer_created', $customer, ['source' => 'unified_directory']);
            return response()->json(['customer_id' => $customer->id, 'created' => true], 201);
        }, 3);
    }
}
