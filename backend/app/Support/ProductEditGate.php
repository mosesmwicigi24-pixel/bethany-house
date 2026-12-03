<?php

namespace App\Support;

use App\Models\Product;
use App\Models\User;
use Illuminate\Http\Exceptions\HttpResponseException;

/**
 * Who may change a product, and which ones (owner, 2026-12-02).
 *
 * "Edit Products" used to mean the whole catalogue, live prices and
 * publishing included. A person who only uploads products needs less, so two
 * keys now sit beside it, each a tick box on the Roles screen:
 *
 *   products.publish    put a product on sale, take it off, archive it.
 *                       Without it, what a person saves is a DRAFT, and a
 *                       product that is already live is not theirs to change.
 *   products.edit_any   work on any product. Without it, only the products
 *                       the person added themselves.
 *
 * A role holding both behaves exactly as "Edit Products" did before; every
 * role that held Edit Products when this shipped was given both (migration
 * 2026_12_02_100000), so nobody lost reach. One place, so the product form,
 * photos, video, variants, measurement sheets and price proposals all ask the
 * same question.
 */
final class ProductEditGate
{
    public const PUBLISH  = 'products.publish';
    public const EDIT_ANY = 'products.edit_any';

    public const NOT_YOURS = 'You can change the products you added. This one was added by someone else.';
    public const IS_LIVE   = 'This product is already published. Ask someone who may publish products to change it.';
    public const NO_PUBLISH = 'You can save products as drafts. Someone who may publish products puts them on sale.';

    public static function holds(?User $user, string $permission): bool
    {
        if (!$user) {
            return false;
        }
        if ($user->hasRole('super_admin', 'sanctum')) {
            return true;   // Gate::before: the owner holds every key
        }
        try {
            return $user->hasPermissionTo($permission, 'sanctum');
        } catch (\Spatie\Permission\Exceptions\PermissionDoesNotExist) {
            return false;
        }
    }

    public static function mayPublish(?User $user): bool
    {
        return self::holds($user, self::PUBLISH);
    }

    /** Why this person may not change this product, or null when they may. */
    public static function refusal(?User $user, Product $product): ?string
    {
        if (!self::holds($user, self::EDIT_ANY) && (int) $product->created_by !== (int) ($user?->id ?? 0)) {
            return self::NOT_YOURS;
        }
        if (!self::mayPublish($user) && $product->status !== Product::STATUS_DRAFT) {
            return self::IS_LIVE;
        }

        return null;
    }

    public static function mayEdit(?User $user, Product $product): bool
    {
        return self::refusal($user, $product) === null;
    }

    public static function assertMayEdit(?User $user, Product $product): void
    {
        if ($message = self::refusal($user, $product)) {
            throw new HttpResponseException(response()->json([
                'message' => $message,
                'code'    => $message === self::NOT_YOURS ? 'PRODUCT_NOT_YOURS' : 'PRODUCT_PUBLISHED',
            ], 403));
        }
    }
}
