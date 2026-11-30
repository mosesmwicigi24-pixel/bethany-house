<?php

namespace App\Services\Auth\ManagedDevice;

use Illuminate\Support\Facades\DB;

/** Safe to run when disabled too; never deletes an unexpired challenge. */
final class PurgeExpiredProofs
{
    public function run(): int
    {
        return DB::table('managed_device_challenges')
            ->where('expires_at', '<=', now()->utc()->format('Y-m-d H:i:s.uP'))->delete();
    }
}
