<?php

namespace App\Services\Auth;

use App\Models\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

/** Location is optional, client-reported and never used as authentication proof. */
class SignInLocation
{
    public function begin(User $user, int $tokenId, string $deviceFacts): string
    {
        $id = (string) Str::uuid();
        DB::table('device_sign_in_locations')->insert([
            'id' => $id, 'user_id' => $user->id, 'token_id' => $tokenId, 'status' => 'pending', 'device_facts' => mb_substr($deviceFacts, 0, 120),
            'capture_expires_at' => now()->addMinutes(15), 'expires_at' => now()->addDays(7), 'created_at' => now(),
        ]);
        return $id;
    }

    public function pending(User $user, int $tokenId): ?array
    {
        $row = DB::table('device_sign_in_locations')->where('user_id', $user->id)->where('token_id', $tokenId)
            ->where('status', 'pending')->where('capture_expires_at', '>', now())->where('expires_at', '>', now())
            ->first(['id', 'capture_expires_at']);
        return $row ? ['event_id' => $row->id, 'expires_in_seconds' => max(0, (int) now()->diffInSeconds(\Carbon\Carbon::parse($row->capture_expires_at), false))] : null;
    }

    /** Returns false for another account/token, an expired request or a repeated decision. */
    public function capture(User $user, int $tokenId, string $id, array $data): bool
    {
        $granted = $data['status'] === 'granted';
        return DB::table('device_sign_in_locations')->where('id', $id)->where('user_id', $user->id)
            ->where('token_id', $tokenId)->where('status', 'pending')->where('capture_expires_at', '>', now())
            ->where('expires_at', '>', now())
            ->update([
                'status' => $data['status'],
                'latitude' => $granted ? $data['latitude'] : null,
                'longitude' => $granted ? $data['longitude'] : null,
                'accuracy_m' => $granted ? $data['accuracy_m'] : null,
                'captured_at' => $granted ? \Carbon\Carbon::parse($data['captured_at'])->timezone(config('app.timezone')) : null,
                'recorded_at' => now(),
            ]) === 1;
    }

    public function read(string $id): ?array
    {
        $row = DB::table('device_sign_in_locations as e')->join('users as u', 'u.id', '=', 'e.user_id')
            ->where('e.id', $id)->where('e.expires_at', '>', now())
            ->first(['e.*', 'u.first_name', 'u.last_name', 'u.email']);
        if (!$row) return null;
        $status = $row->status === 'pending' && now()->greaterThanOrEqualTo(\Carbon\Carbon::parse($row->capture_expires_at)) ? 'unavailable' : $row->status;
        return [
            'event_id' => $row->id, 'status' => $status,
            'latitude' => $status === 'granted' ? (float) $row->latitude : null,
            'longitude' => $status === 'granted' ? (float) $row->longitude : null,
            'accuracy_m' => $status === 'granted' ? (float) $row->accuracy_m : null,
            'captured_at' => $status === 'granted' ? \Carbon\Carbon::parse($row->captured_at)->toIso8601String() : null,
            'recorded_at' => $row->recorded_at ? \Carbon\Carbon::parse($row->recorded_at)->toIso8601String() : null,
            'source' => 'browser-reported',
            'device' => $row->device_facts,
            // Joined at read time; these are the account's current details,
            // not a historical identity snapshot from when it signed in.
            'account_name' => trim($row->first_name . ' ' . $row->last_name),
            'account_email' => $row->email,
            'expires_at' => \Carbon\Carbon::parse($row->expires_at)->toIso8601String(),
        ];
    }

    public function purgeExpired(): int
    {
        return DB::table('device_sign_in_locations')->where('expires_at', '<=', now())->delete();
    }
}
