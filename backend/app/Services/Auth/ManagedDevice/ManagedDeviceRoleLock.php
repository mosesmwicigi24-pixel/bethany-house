<?php

namespace App\Services\Auth\ManagedDevice;

use App\Models\User;
use Illuminate\Support\Facades\DB;
use LogicException;

/** Row-lock and recheck the exact direct role assignment in this transaction. */
final class ManagedDeviceRoleLock
{
    public function isSuperAdmin(User $user): bool
    {
        if (DB::transactionLevel() < 1) throw new LogicException('A transaction is required for role authorization.');
        $tables = config('permission.table_names');
        $role = DB::table($tables['roles'])->where('name', 'super_admin')->where('guard_name', 'sanctum')->lockForUpdate()->first();
        if (!$role) return false;
        $key = config('permission.column_names.model_morph_key', 'model_id');
        return DB::table($tables['model_has_roles'])->where('role_id', $role->id)
            ->where('model_type', $user->getMorphClass())->where($key, $user->id)->lockForUpdate()->first() !== null;
    }
}
