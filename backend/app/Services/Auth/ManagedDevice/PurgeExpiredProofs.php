<?php

namespace App\Services\Auth\ManagedDevice;

use Illuminate\Support\Facades\DB;

/** Safe to run when disabled too; never deletes an unexpired challenge. */
final class PurgeExpiredProofs
{
    private const MAX_PER_RUN = 500;

    public function run(): int
    {
        $cutoff = now()->utc()->format('Y-m-d H:i:s.uP');
        $ids = DB::table('managed_device_challenges')->where('expires_at', '<=', $cutoff)
            ->orderBy('expires_at')->orderBy('id')->limit(self::MAX_PER_RUN)->pluck('id')->all();
        if (!$ids) return 0;
        // Concurrent purgers may select the same IDs. Recheck expiry at the
        // delete so no row that has become live is removed by a stale read.
        return DB::table('managed_device_challenges')->whereIn('id', $ids)->where('expires_at', '<=', $cutoff)->delete();
    }
}
