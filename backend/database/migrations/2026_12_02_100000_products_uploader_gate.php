<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\Models\Role;
use Spatie\Permission\PermissionRegistrar;

/**
 * A person who only uploads products (owner, 2026-12-02).
 *
 * "Edit Products" meant the whole catalogue, live prices and publishing
 * included. Two keys now sit beside it (App\Support\ProductEditGate):
 *
 *   products.publish    put on sale / take off / archive; without it a save
 *                       stays a draft and a live product is not theirs to change
 *   products.edit_any   any product, categories, reviews; without it only the
 *                       products the person added
 *
 * "Added by" needs a column: products.created_by. Products that exist today
 * have nobody recorded, so they belong to no uploader — only a holder of
 * products.edit_any reaches them, which is what they were before.
 *
 * NOBODY LOSES REACH. Every role that holds products.edit when this runs is
 * given both new keys, so it behaves exactly as it did. The one exception is
 * the role the owner made for this purpose, `product_uploader`: it is left
 * with view + create + edit only, which is the point. (Deploys do not run
 * permission:sync, so the grant has to happen here.)
 */
return new class extends Migration
{
    private const NEW_KEYS = ['products.publish', 'products.edit_any'];
    private const UPLOADER = 'product_uploader';

    public function up(): void
    {
        if (!Schema::hasColumn('products', 'created_by')) {
            Schema::table('products', function (Blueprint $table) {
                $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
            });
        }

        $new = [];
        foreach (self::NEW_KEYS as $name) {
            $new[] = Permission::firstOrCreate(['name' => $name, 'guard_name' => 'sanctum']);
        }

        $edit = Permission::where('name', 'products.edit')->where('guard_name', 'sanctum')->first();
        if ($edit) {
            $roleIds = DB::table('role_has_permissions')->where('permission_id', $edit->id)->pluck('role_id');
            foreach (Role::whereIn('id', $roleIds)->get() as $role) {
                if ($role->name === self::UPLOADER) {
                    continue;
                }
                $role->givePermissionTo($new);
            }
        }

        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }

    public function down(): void
    {
        // The keys go, and with them the narrowing: products.edit is the
        // whole catalogue again. created_by is kept — it is a fact about the
        // record, and dropping it would lose who added what.
        foreach (self::NEW_KEYS as $name) {
            Permission::where('name', $name)->where('guard_name', 'sanctum')->first()?->delete();
        }

        app(PermissionRegistrar::class)->forgetCachedPermissions();
    }
};
