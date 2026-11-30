<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * Product-page content follows its product through the slug cleanup.
 *
 * WHAT WENT WRONG. A product's storefront page content (poster, highlights,
 * "closer look", chapters, pillars) lives in `banners` under the TEXT key
 * `placement = 'product:<slug>'`. 2026_30_07_000002_fix_product_slugs renamed
 * 36 products and moved nothing in `banners`, so every renamed product's page
 * content stayed behind at its old slug:
 *
 *   - where another product then took that slug, the shopper sees the WRONG
 *     product's story — the Silver Communion Cups page (KES 100) carried the
 *     Golden Communion Tray's poster, "In stock · KES 22,000" and all (ten
 *     pages like this on production, 2026-11-30);
 *   - where the old slug simply died, the content is orphaned and the product
 *     it was written for shows none.
 *
 * Links typed into content blocks before the cleanup have the same fault: the
 * homepage's "Lord's Table" slide points at /product/silver-communion-cups,
 * which was the tray's address when the link was written.
 *
 * WHAT THIS DOES, for each rename in the original order:
 *   1. Blocks at `product:<old slug>` that pre-date the cleanup move to the
 *      product's CURRENT slug (looked up by SKU, so a later merge or rename is
 *      followed too) — unless that page already has content of its own, in
 *      which case nothing is touched and the case is logged.
 *   2. A block link that is exactly `/product/<old slug>` and pre-dates the
 *      cleanup is re-pointed to the product's current slug.
 *
 * "Pre-dates the cleanup" = created before the first redirect row that
 * migration wrote. Anything created since was keyed (or linked) knowingly
 * against today's slugs and is left exactly as found. With no such redirect
 * row — a fresh database, where the cleanup had nothing to rename — this is a
 * no-op.
 *
 * Order matters and is the cleanup's own: the Eliad oil's blocks leave
 * `product:white-cassock` before the White Cassock's own blocks arrive there.
 *
 * Written 2026-11-30; the filename prefix is a sort key (see
 * 2026_31_07_000002) so this runs after the cleanup it completes.
 */
return new class extends Migration
{
    /**
     * [sku, the slug it was renamed FROM] — 2026_30_07_000002's RENAMES, in
     * its order. The destination is not repeated here: it is read live.
     */
    private const RENAMED_FROM = [
        ['COM-PO-001', '1000-pieces-of-bread'],
        ['KU5ZE5ZFY', 'holy-communion-bread-500pcs-ku5ze5zfy'],
        ['CWIZIB1ZL', 'communion-bread-250pcs-cwizib1zl'],
        ['UE81UOJY5', 'trail-product-ue81uojy5'],
        ['RONG11JY7-7176', 'cincture-belt'],
        ['FBU30QUE0-499E', 'white-cassock'],
        ['98UBCKKHD-F3FF', 'anointing-oil-eliad-olive-oil-750ml'],
        ['GOW-C-001-D71C', 'chasuble-1'],
        ['ML8FMKZQL-7661', 'custom-designed-dress'],
        ['CLF-001', 'the-365-day-childrens-bible'],
        ['537OU8Q5Z-E4C6', 'cincture-rope'],
        ['XYULGK29K-5D98', 'silver-communion-cups'],
        ['OCJN841JK-8CD6', 'biblia-yangu-kubwa-niipendayo'],
        ['XZIQU3RFM-8032', 'executive-water-bottle'],
        ['YX9PKFQQ5-FDB7-SHIRT', 'glass-cups'],
        ['CVB-0010', 'the-carry-along-bible'],
        ['843GLV9RC-D69A', 'preaching-gown-1'],
        ['CAC-001-01', 'the-carry-along-bible-9co393v3r'],
        ['CLE-PCB-001', 'princes-cassock-blue'],
        ['FBU30QUE0', 'white-cassock-fbu30que0'],
        ['1HNCF393W', 'the-365-day-childrens-bible-1hncf393w'],
        ['OCJN841JK', 'biblia-yangu-kubwa-niipendayo-ocjn841jk'],
        ['XZIQU3RFM', 'executive-water-bottle-xziqu3rfm'],
        ['YX9PKFQQ5', 'glass-cups-yx9pkfqq5'],
        ['843GLV9RC', 'preaching-gown-843glv9rc'],
        ['RONG11JY7', 'cincture-belt-rong11jy7'],
        ['537OU8Q5Z', 'cincture-rope-537ou8q5z'],
        ['ML8FMKZQL', 'custom-designed-dress-ml8fmkzql'],
        ['COM-SCC-001', 'silver-communion-cups-1'],
        ['OUTOIDPWY', 'tallit-prayer-shawl-medium-outoidpwy'],
        ['CSMHIJ6R8', 'pectoral-cross-csmhij6r8'],
        ['7IM6K8KA4', 'chalice-cup-medium-7im6k8ka4'],
        ['CLE-R-001', 'ring-1'],
        ['VES-SR-001', 'staffcroziersheherd-rod'],
        ['CLE-S-009', 'stole'],
        ['M3BXRUQJC', 'canon-gown-m3bxruqjc'],
    ];

    public function up(): void
    {
        if (!Schema::hasTable('product_slug_redirects')) {
            return;
        }

        // When the cleanup ran here. No redirect row = it renamed nothing.
        $cutoff = DB::table('product_slug_redirects')
            ->whereIn('old_slug', array_column(self::RENAMED_FROM, 1))
            ->min('created_at');
        if ($cutoff === null) {
            return;
        }

        $now = now();

        foreach (self::RENAMED_FROM as [$sku, $old]) {
            $product = DB::table('products')->where('sku', $sku)->whereNull('deleted_at')->first();
            if (!$product || $product->slug === $old) {
                continue; // absent here, or never renamed: its content is where it belongs
            }
            $current = $product->slug;

            // 1 ── the page content
            $stranded = DB::table('banners')
                ->where('placement', "product:{$old}")
                ->whereNull('deleted_at')
                ->where('created_at', '<', $cutoff);

            if ((clone $stranded)->exists()) {
                $hasOwn = DB::table('banners')
                    ->where('placement', "product:{$current}")
                    ->whereNull('deleted_at')
                    ->exists();

                if ($hasOwn) {
                    error_log("product-pages: '{$current}' already has page content — blocks at 'product:{$old}' left in place");
                } else {
                    $stranded->update(['placement' => "product:{$current}", 'updated_at' => $now]);
                }
            }

            // 2 ── links written when <old> was this product's address
            DB::table('banners')
                ->where('link_url', "/product/{$old}")
                ->whereNull('deleted_at')
                ->where('created_at', '<', $cutoff)
                ->update(['link_url' => "/product/{$current}", 'updated_at' => $now]);
        }
    }

    public function down(): void
    {
        // Deliberately not reversed: putting a product's page content back
        // under another product's address would restore the defect.
    }
};
