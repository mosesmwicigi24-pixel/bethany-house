<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

/**
 * Page content for a product that was never created is taken down.
 *
 * "Communion Ware Deluxe Set" (slug communion-ware-deluxe, KES 35,000) was a
 * showcase item in the storefront's first build. The catalogue publishes no
 * such product and, the owner confirmed on 2026-11-30, it is not something
 * the shop sells. `products:seed-pages` (which also covers drafts) once
 * generated a full product page for it — ten content blocks at
 * `banners.placement = 'product:communion-ware-deluxe'`, among them a poster
 * reading "In stock · ships nationwide | KES 35,000". No page shows them
 * (the storefront redirects that address to the Golden Communion Tray), but
 * they are a price and a stock claim for a product that does not exist,
 * waiting for something to read them.
 *
 * They are soft-deleted, the way 2026_31_07_000003 retired the invented
 * reviews: the rows stay, `deleted_at` is set and `is_active` cleared.
 *
 * Guard: if a product is PUBLISHED at that slug — active, with a publish
 * date that has arrived, the same test the public catalogue applies — its
 * page content is real and nothing is touched. An unpublished record (a
 * draft or an archived leftover) does not keep the content alive: shoppers
 * cannot reach it, and no product row is touched here either way.
 *
 * Idempotent. A database without those blocks is a no-op.
 */
return new class extends Migration
{
    private const SLUG = 'communion-ware-deluxe';

    public function up(): void
    {
        $published = DB::table('products')
            ->where('slug', self::SLUG)
            ->whereNull('deleted_at')
            ->where('status', 'active')
            ->whereNotNull('published_at')
            ->where('published_at', '<=', now())
            ->exists();
        if ($published) {
            error_log("deluxe-set: a published product holds '" . self::SLUG . "' — its page content is left in place");

            return;
        }

        $now = now();
        DB::table('banners')
            ->where('placement', 'product:' . self::SLUG)
            ->whereNull('deleted_at')
            ->update(['deleted_at' => $now, 'is_active' => false, 'updated_at' => $now]);
    }

    public function down(): void
    {
        DB::table('banners')
            ->where('placement', 'product:' . self::SLUG)
            ->whereNotNull('deleted_at')
            ->update(['deleted_at' => null, 'is_active' => true, 'updated_at' => now()]);
    }
};
