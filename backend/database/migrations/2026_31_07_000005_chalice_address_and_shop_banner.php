<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * Two leftovers from the storefront's first build, both typed as placeholders
 * and never replaced.
 *
 * 1. THE CHALICE'S ADDRESS. The Golden Chalice Cup with Paten Set (SKU
 *    SF-CHL-01) lives at /product/chalice-royale. "Chalice Royale" was a
 *    working title; nothing the shop sells or says is called that. The July
 *    slug cleanup (2026_30_07_000002) deliberately skipped the SF-* slugs
 *    because the storefront's curated overlay keyed on them. The storefront
 *    now understands both addresses, so the slug can say what the product is:
 *
 *        chalice-royale  →  golden-chalice-cup-with-paten-set
 *
 *    Done the way the cleanup did it, plus the step it missed (see
 *    2026_31_07_000004): the old slug gets a product_slug_redirects row, so
 *    ProductController::show() and the storefront checkout keep resolving old
 *    links and in-flight carts; the product's page content
 *    (`banners.placement = 'product:<slug>'`) and every content-block link to
 *    the old address move with it.
 *
 * 2. THE SHOP PAGE BANNER. 2026_26_07_000001 seeded the Shop Page Hero as
 *    "Easter is coming. / Is the sanctuary ready? … guaranteed delivery
 *    before Holy Week", linking to the chalice. It has read that way all
 *    year, promising a delivery date for a season that has passed, and its
 *    button leads to a sold-out product. Where the block STILL carries the
 *    seeded words, they are replaced with wording that is true in any season
 *    and a link to the communion department. The block's picture and theme
 *    are kept. A block whose words the owner has edited is left exactly as
 *    found; a link the owner has changed is kept.
 *
 * Nothing here touches a price, stock, an order or a payment.
 *
 * Idempotent: a second run finds the slug already renamed and the words
 * already replaced, and changes nothing. A fresh database (no such product,
 * no such block) is a no-op.
 *
 * Written 2026-11-30; the filename prefix is a sort key (see
 * 2026_31_07_000002) so this runs after the seeds and cleanup it follows.
 */
return new class extends Migration
{
    private const SKU = 'SF-CHL-01';
    private const OLD = 'chalice-royale';
    private const NEW = 'golden-chalice-cup-with-paten-set';

    /** The Shop Page Hero exactly as 2026_26_07_000001 seeded it. */
    private const SEEDED = [
        'title'    => 'Is the sanctuary ready?',
        'subtitle' => 'Communion ware, fresh hosts and seasonal vestments — order early for guaranteed delivery before Holy Week.',
        'eyebrow'  => 'Easter is coming.',
    ];

    /** Its replacement: no season, no delivery promise, no price. */
    private const EVERGREEN = [
        'title'     => 'Everything for Communion, in one order.',
        'subtitle'  => 'Hosts, wine, cups, trays and chalices — delivered across Kenya and beyond.',
        'eyebrow'   => "The Lord's Table.",
        'link_text' => 'Shop communion',
        'link_url'  => '/category/communion-elements',
    ];

    public function up(): void
    {
        $this->renameChalice();
        $this->refreshShopBanner();
    }

    private function renameChalice(): void
    {
        $product = DB::table('products')->where('sku', self::SKU)->whereNull('deleted_at')->first();
        if (!$product) {
            return; // not in this environment
        }

        $now = now();

        if ($product->slug === self::OLD) {
            // Occupancy check includes soft-deleted rows — the unique index does.
            $occupied = DB::table('products')->where('slug', self::NEW)->where('id', '!=', $product->id)->exists();
            if ($occupied) {
                error_log("chalice-address: target '" . self::NEW . "' occupied — " . self::SKU . " left at '" . self::OLD . "'");
                return;
            }

            DB::table('products')->where('id', $product->id)->update(['slug' => self::NEW, 'updated_at' => $now]);

            if (Schema::hasTable('product_slug_redirects')) {
                DB::table('product_slug_redirects')->updateOrInsert(
                    ['old_slug' => self::OLD],
                    ['product_id' => $product->id, 'created_at' => $now],
                );
                // The new slug is live now: nothing may redirect away from it.
                DB::table('product_slug_redirects')->where('old_slug', self::NEW)->delete();
            }
        } elseif ($product->slug !== self::NEW) {
            return; // renamed to something else by hand: not ours to follow
        }

        // The page content follows the product — unless the new address
        // somehow already has content of its own, which is then left alone.
        $stranded = DB::table('banners')->where('placement', 'product:' . self::OLD)->whereNull('deleted_at');
        if ((clone $stranded)->exists()) {
            $hasOwn = DB::table('banners')->where('placement', 'product:' . self::NEW)->whereNull('deleted_at')->exists();
            if ($hasOwn) {
                error_log("chalice-address: 'product:" . self::NEW . "' already has page content — blocks at 'product:" . self::OLD . "' left in place");
            } else {
                $stranded->update(['placement' => 'product:' . self::NEW, 'updated_at' => $now]);
            }
        }

        // Content-block links to the old address (the homepage hero's button).
        DB::table('banners')
            ->where('link_url', '/product/' . self::OLD)
            ->whereNull('deleted_at')
            ->update(['link_url' => '/product/' . self::NEW, 'updated_at' => $now]);
    }

    private function refreshShopBanner(): void
    {
        $blocks = DB::table('banners')
            ->where('placement', 'shop')
            ->where('position', 'shop_hero')
            ->where('title', self::SEEDED['title'])
            ->where('subtitle', self::SEEDED['subtitle'])
            ->whereNull('deleted_at')
            ->get();

        foreach ($blocks as $block) {
            $styles = is_string($block->styles) ? (json_decode($block->styles, true) ?: []) : (array) ($block->styles ?? []);
            if (($styles['eyebrow'] ?? null) !== self::SEEDED['eyebrow']) {
                continue; // the headline was edited: the owner's words stand
            }
            $styles['eyebrow'] = self::EVERGREEN['eyebrow'];

            $change = [
                'title'      => self::EVERGREEN['title'],
                'subtitle'   => self::EVERGREEN['subtitle'],
                'styles'     => json_encode($styles, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
                'updated_at' => now(),
            ];
            // The button moves only if it is still the seeded one (the chalice,
            // at either address); a link the owner chose is kept.
            if (in_array($block->link_url, ['/product/' . self::OLD, '/product/' . self::NEW], true)) {
                $change['link_url'] = self::EVERGREEN['link_url'];
                $change['link_text'] = self::EVERGREEN['link_text'];
            }

            DB::table('banners')->where('id', $block->id)->update($change);
        }
    }

    public function down(): void
    {
        // The address goes back; the Easter wording does not — restoring a
        // lapsed delivery promise would restore the defect.
        $product = DB::table('products')->where('sku', self::SKU)->whereNull('deleted_at')->first();
        if (!$product || $product->slug !== self::NEW) {
            return;
        }
        if (DB::table('products')->where('slug', self::OLD)->where('id', '!=', $product->id)->exists()) {
            return;
        }

        $now = now();
        DB::table('products')->where('id', $product->id)->update(['slug' => self::OLD, 'updated_at' => $now]);
        if (Schema::hasTable('product_slug_redirects')) {
            DB::table('product_slug_redirects')->where('old_slug', self::OLD)->delete();
        }
        DB::table('banners')->where('placement', 'product:' . self::NEW)
            ->update(['placement' => 'product:' . self::OLD, 'updated_at' => $now]);
        DB::table('banners')->where('link_url', '/product/' . self::NEW)
            ->update(['link_url' => '/product/' . self::OLD, 'updated_at' => $now]);
    }
};
