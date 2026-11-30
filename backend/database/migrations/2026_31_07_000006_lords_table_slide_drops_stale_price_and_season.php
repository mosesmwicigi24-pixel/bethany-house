<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

/**
 * The homepage's "Lord's Table" slide stops quoting a price nothing sells at
 * and a season that has passed.
 *
 * WHAT IS WRONG. Two homepage content blocks advertise the Golden Communion
 * Tray as "… ready before Holy Week. From KES 35,000." under the label
 * "Holy Week Offer":
 *
 *   - home_promo, seeded by 2026_26_07_000001:
 *       "Golden Communion Tray — one set, one delivery, ready before Holy
 *        Week. From KES 35,000. We deliver across the world."
 *   - home_hero, the same sentence as the owner later re-worded it:
 *       "Golden Communion Tray — one Tray Set, one delivery, ready before
 *        Holy Week. From KES 35,000.  We deliver Across the WORLD!"
 *
 * The tray's price is KES 22,000 (product_prices, set 2026-09-02); no product
 * in the catalogue costs 35,000. The figure was the price of "Communion Ware
 * Deluxe Set", a showcase item in the storefront's first build that was never
 * created here. The owner confirmed on 2026-11-30 that no KES 35,000 set
 * exists and that the price and the Holy Week wording should come out.
 *
 * WHAT THIS DOES, to homepage hero and promo blocks only:
 *   1. removes the sentence "From KES 35,000." from the block's text;
 *   2. removes the promise "ready before Holy Week" from the block's text;
 *   3. changes the label "Holy Week Offer" to "Communion".
 * Every other word, the picture, the button and the theme are kept exactly as
 * the owner has them. A block carrying none of the three is not touched.
 *
 * No price is set or changed anywhere: the storefront shows the tray's price
 * from the catalogue. Idempotent — a second run finds nothing to remove.
 *
 * Written 2026-11-30; the filename prefix is a sort key (see
 * 2026_31_07_000002) so this runs after the seed it corrects.
 */
return new class extends Migration
{
    private const STALE_PRICE  = 'From KES 35,000';
    private const STALE_SEASON = 'ready before Holy Week';
    private const STALE_LABEL  = 'Holy Week Offer';
    private const LABEL        = 'Communion';

    public function up(): void
    {
        $blocks = DB::table('banners')
            ->where('placement', 'homepage')
            ->whereIn('position', ['home_hero', 'home_promo'])
            ->whereNull('deleted_at')
            ->get();

        foreach ($blocks as $block) {
            $change = [];

            $text = self::clean((string) ($block->subtitle ?? ''));
            if ($block->subtitle !== null && $text !== $block->subtitle
                && (str_contains($block->subtitle, self::STALE_PRICE) || str_contains($block->subtitle, self::STALE_SEASON))) {
                $change['subtitle'] = $text;
            }

            $styles = is_string($block->styles) ? (json_decode($block->styles, true) ?: []) : (array) ($block->styles ?? []);
            if (($styles['eyebrow'] ?? null) === self::STALE_LABEL) {
                $styles['eyebrow'] = self::LABEL;
                $change['styles'] = json_encode($styles, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            }

            if ($change) {
                DB::table('banners')->where('id', $block->id)->update($change + ['updated_at' => now()]);
            }
        }
    }

    /** The text without the stale price sentence and the stale season promise. */
    private static function clean(string $text): string
    {
        // ", ready before Holy Week" — the clause and the comma that led into it.
        $text = preg_replace('/,?\s*' . preg_quote(self::STALE_SEASON, '/') . '/u', '', $text);
        // "From KES 35,000." — the whole sentence, with its full stop.
        $text = preg_replace('/\s*' . preg_quote(self::STALE_PRICE, '/') . '\.?/u', '', $text);

        return trim(preg_replace('/[ \t]{2,}/u', ' ', $text));
    }

    public function down(): void
    {
        // Deliberately not reversed: it would put back a price no product has
        // and a delivery promise for a season that has passed. The texts as
        // they stood are recorded in the docblock above.
    }
};
