<?php

namespace Tests\Feature;

use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

class PosClerkExpenseControlMigrationTest extends TestCase
{
    use RefreshDatabase;

    public function test_revocation_is_role_specific_and_idempotent(): void
    {
        Artisan::call('permission:sync');

        $clerk = Role::findByName('pos_clerk', 'sanctum');
        $finance = Role::findByName('finance_manager', 'sanctum');
        $keys = ['expenses.approve', 'expenses.budgets'];
        $permissions = Permission::where('guard_name', 'sanctum')->whereIn('name', $keys)->get();
        $clerk->givePermissionTo($permissions);
        $user = User::factory()->create();
        $user->givePermissionTo($permissions);

        $otherClerkGrants = $clerk->permissions()->whereNotIn('name', $keys)->pluck('name')->sort()->values()->all();
        $financeGrants = $finance->permissions()->pluck('name')->sort()->values()->all();

        $migration = require database_path('migrations/2026_12_26_230000_revoke_pos_clerk_expense_control.php');
        $migration->up();
        $migration->up();

        $this->assertSame($otherClerkGrants, $clerk->fresh()->permissions()->pluck('name')->sort()->values()->all());
        $this->assertSame($financeGrants, $finance->fresh()->permissions()->pluck('name')->sort()->values()->all());
        foreach ($keys as $key) {
            $this->assertTrue($user->fresh()->hasDirectPermission($key));
        }
    }
}
