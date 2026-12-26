<?php

use Illuminate\Database\Migrations\Migration;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

return new class extends Migration
{
    public function up(): void
    {
        $role = Role::where('name', 'pos_clerk')->where('guard_name', 'sanctum')->first();

        if ($role) {
            $permissions = $role->permissions()
                ->whereIn('name', ['expenses.approve', 'expenses.budgets'])
                ->get();

            foreach ($permissions as $permission) {
                $role->revokePermissionTo($permission);
            }
        }

        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }

    public function down(): void
    {
        // A rollback must not grant expense approval or budget control to cashiers.
    }
};
