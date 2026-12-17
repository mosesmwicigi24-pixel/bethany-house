<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Customer;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

final class NeemaContactController extends Controller
{
    public function sync(Request $request, string $person): JsonResponse
    {
        $key = (string) config('services.neema.contact_sync_key');
        abort_if(strlen($key) < 32, 404);
        abort_unless(hash_equals($key, (string) $request->bearerToken()), 403);

        $input = $request->validate([
            'name' => ['required', 'string', 'max:200', 'regex:/\p{L}/u'],
            'phone' => ['required', 'string', 'regex:/^\+[1-9][0-9]{8,14}$/D'],
            'confirmation' => ['nullable', 'string', 'regex:/^[a-f0-9]{64}$/D'],
        ]);
        $person = strtolower($person);
        $name = Str::squish($input['name']);
        $phone = $input['phone'];

        return DB::transaction(function () use ($input, $key, $person, $name, $phone) {
            // Serialize replays by person and simultaneous claims for the same phone.
            foreach (['neema-person:' . $person, 'neema-phone:' . $phone] as $lock) {
                DB::select('select pg_advisory_xact_lock(hashtextextended(?, 0))', [$lock]);
            }

            $link = DB::table('neema_contact_links')->where('person_id', $person)->first();
            // Include archived records in the collision check. A match must be
            // an active customer with the full number, including country code.
            $candidates = Customer::withTrashed()->whereRaw(
                "(normalize_phone(phone) = ? OR ((phone LIKE '%/%' OR phone LIKE '%,%')
                    AND EXISTS (SELECT 1 FROM regexp_split_to_table(phone, '[/,]') AS part
                        WHERE normalize_phone(part) = ?)))", [$phone, $phone]
            )->orderBy('id')->limit(2)->lockForUpdate()->get();

            if ($candidates->count() > 1) {
                return response()->json(['status' => 'shared_phone']);
            }

            $customer = $candidates->first();
            if ($link && (! $customer || (int) $link->customer_id !== (int) $customer->id)) {
                return response()->json(['status' => 'linked_phone_changed']);
            }
            if ($customer && ($customer->trashed() || $customer->status !== 'active')) {
                return response()->json(['status' => 'inactive_contact']);
            }

            $created = $customer === null;
            if ($created) {
                // An approval is for a specific existing contact, never for
                // creation if that contact disappears before the retry.
                if (! empty($input['confirmation'])) {
                    return response()->json(['status' => 'confirmation_expired']);
                }
                [$first, $last] = array_pad(explode(' ', $name, 2), 2, '');
                $customer = Customer::create([
                    'customer_number' => 'NEEMA-' . str_replace('-', '', $person),
                    'first_name' => Str::substr($first, 0, 100),
                    'last_name' => Str::substr($last, 0, 100),
                    'phone' => $phone,
                    'wa_marketing_opt_out' => true,
                ]);
            }

            $hubName = trim($customer->first_name . ' ' . $customer->last_name);
            $ticket = hash_hmac('sha256', json_encode([
                $person, $customer->id, $phone, $name, $hubName,
            ], JSON_THROW_ON_ERROR), $key);
            $confirmed = isset($input['confirmation']) && hash_equals($ticket, $input['confirmation']);

            if (! $link && ! $created && ! $confirmed && Str::lower($name) !== Str::lower(Str::squish($hubName))) {
                return response()->json([
                    'status' => 'verify_name',
                    'hub_name' => $hubName,
                    'confirmation' => $ticket,
                ]);
            }

            if (! $link) {
                DB::table('neema_contact_links')->insert([
                    'person_id' => $person,
                    'customer_id' => $customer->id,
                    'linked_at' => now(),
                    'link_method' => $created ? 'created' : ($confirmed ? 'staff_confirmed' : 'matched'),
                ]);
            }

            return response()->json([
                'status' => 'linked',
                'customer_id' => $customer->id,
                'hub_name' => $hubName,
            ]);
        }, 3)->header('Cache-Control', 'no-store');
    }
}
