<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Models\ProductTranslation;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * The 2026_30_07 catalog data migrations run against an empty test database
 * (no-op) during RefreshDatabase; these tests re-run their up() against
 * products created to mirror live rows, proving the enrichment, the slug
 * renames, the redirect fallbacks and the backup snapshots all behave.
 */
class CatalogContentMigrationTest extends TestCase
{
    use RefreshDatabase;

    private function runMigration(string $file): void
    {
        $migration = include database_path("migrations/{$file}");
        $migration->up();
    }

    private function makeProduct(string $sku, string $slug, string $name, array $overrides = []): Product
    {
        $product = Product::factory()->create(array_merge([
            'sku'          => $sku,
            'slug'         => $slug,
            'status'       => 'active',
            'published_at' => now()->subDay(),
        ], $overrides));

        ProductTranslation::create([
            'product_id'        => $product->id,
            'language_code'     => 'en',
            'name'              => $name,
            'short_description' => 'old short',
            'description'       => '<p>old description</p>',
        ]);

        return $product->fresh();
    }

    public function test_enrichment_migration_fills_content_and_backs_up_old_values(): void
    {
        $product = $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');

        $this->runMigration('2026_30_07_000001_enrich_product_catalog_content.php');

        $t = DB::table('product_translations')
            ->where('product_id', $product->id)->where('language_code', 'en')->first();
        $this->assertNotSame('old short', $t->short_description);
        $this->assertNotSame('<p>old description</p>', $t->description);
        $this->assertStringContainsString('<p>', $t->description);

        $fresh = $product->fresh();
        $this->assertNotEmpty($fresh->features);
        $this->assertNotEmpty($fresh->features[0]['text']);
        $this->assertNotEmpty($fresh->aliases);

        $seo = DB::table('product_seo')
            ->where('product_id', $product->id)->where('language_code', 'en')->first();
        $this->assertNotNull($seo);
        $this->assertNotEmpty($seo->meta_title);
        $this->assertLessThanOrEqual(58, mb_strlen($seo->meta_title));
        $this->assertLessThanOrEqual(158, mb_strlen($seo->meta_description));

        // Old values snapshotted for rollback.
        $backup = DB::table('product_content_backup_20260730')->where('product_id', $product->id)->first();
        $this->assertSame('old short', $backup->old_short_description);

        // Re-run is idempotent: still exactly one backup row, content stable.
        $this->runMigration('2026_30_07_000001_enrich_product_catalog_content.php');
        $this->assertSame(1, DB::table('product_content_backup_20260730')->where('product_id', $product->id)->count());
    }

    public function test_slug_migration_renames_and_leaves_redirects(): void
    {
        $mitre = $this->makeProduct('CVB-0010', 'the-carry-along-bible', 'Mitre');
        // A swap pair: the oil vacates white-cassock, the cassock then claims it.
        $oil     = $this->makeProduct('FBU30QUE0-499E', 'white-cassock', 'Eliad Anointing Oil');
        $cassock = $this->makeProduct('FBU30QUE0', 'white-cassock-fbu30que0', 'White Cassock');

        $this->runMigration('2026_30_07_000002_fix_product_slugs.php');

        $this->assertSame('mitre', $mitre->fresh()->slug);
        $this->assertSame('eliad-anointing-oil', $oil->fresh()->slug);
        $this->assertSame('white-cassock', $cassock->fresh()->slug);

        // Dead old slug → redirect row to the renamed product.
        $this->assertSame(
            $mitre->id,
            (int) DB::table('product_slug_redirects')->where('old_slug', 'the-carry-along-bible')->value('product_id'),
        );
        // Self-healed slug (white-cassock is live again, owned by the right
        // product) must NOT have a redirect row hijacking it.
        $this->assertDatabaseMissing('product_slug_redirects', ['old_slug' => 'white-cassock']);
    }

    public function test_show_resolves_old_slug_through_redirects(): void
    {
        $mitre = $this->makeProduct('CVB-0010', 'the-carry-along-bible', 'Mitre');
        $this->runMigration('2026_30_07_000002_fix_product_slugs.php');

        $res = $this->getJson('/api/v1/products/the-carry-along-bible')->assertOk();
        $this->assertSame('mitre', $res->json('product.slug'));
        $this->assertSame('the-carry-along-bible', $res->json('product.redirected_from'));

        // The canonical slug serves normally, without the redirect marker.
        $direct = $this->getJson('/api/v1/products/mitre')->assertOk();
        $this->assertNull($direct->json('product.redirected_from'));
    }

    public function test_checkout_remaps_old_cart_slugs_before_validation(): void
    {
        $this->makeProduct('CVB-0010', 'the-carry-along-bible', 'Mitre');
        $this->runMigration('2026_30_07_000002_fix_product_slugs.php');

        // Deliberately omit customer/delivery fields: if the old slug had NOT
        // been remapped, exists:products,slug would list items.0.slug among the
        // errors. Its absence proves the pre-validation remap ran.
        $res = $this->postJson('/api/v1/storefront/orders', [
            'items' => [['slug' => 'the-carry-along-bible', 'quantity' => 1]],
        ])->assertStatus(422);

        $this->assertArrayNotHasKey('items.0.slug', $res->json('errors'));
    }

    // ── 2026_31_07_000004: page content + links follow the renamed product ──

    /** One page block, created $at, at the given placement. */
    private function pageBlock(string $placement, string $position, string $title, $at, array $extra = []): int
    {
        return DB::table('banners')->insertGetId(array_merge([
            'placement' => $placement, 'position' => $position, 'sort_order' => 1,
            'title' => $title, 'is_active' => true, 'created_at' => $at, 'updated_at' => $at,
        ], $extra));
    }

    /**
     * The production case in miniature: the tray lived at
     * silver-communion-cups; the cleanup moved it to golden-communion-tray
     * and gave the vacated slug to the cups.
     */
    private function seedTrayAndCupsAfterCleanup(): array
    {
        $tray = $this->makeProduct('XYULGK29K-5D98', 'golden-communion-tray', 'Golden Communion Tray');
        $cups = $this->makeProduct('COM-SCC-001', 'silver-communion-cups', 'Silver Communion Cups');
        // The cleanup ran yesterday (its redirect rows carry the time).
        DB::table('product_slug_redirects')->insert([
            'old_slug' => 'silver-communion-cups-1', 'product_id' => $cups->id, 'created_at' => now()->subDay(),
        ]);

        return [$tray, $cups];
    }

    public function test_page_content_moves_to_the_product_it_was_written_for(): void
    {
        $this->seedTrayAndCupsAfterCleanup();
        $before = now()->subDays(5);
        // Written for the tray while it lived at the cups' present address…
        $poster = $this->pageBlock('product:silver-communion-cups', 'product_poster', 'Golden Communion Tray for the Lord\'s Table', $before);
        $pillar = $this->pageBlock('product:silver-communion-cups', 'product_pillar', 'Ready to ship', $before);
        // …and the cups' own, written at the address that then died.
        $cupsPoster = $this->pageBlock('product:silver-communion-cups-1', 'product_poster', 'Silver Communion Cups', $before);

        $this->runMigration('2026_31_07_000004_product_pages_follow_slug_renames.php');

        $at = fn (int $id) => DB::table('banners')->where('id', $id)->value('placement');
        $this->assertSame('product:golden-communion-tray', $at($poster));
        $this->assertSame('product:golden-communion-tray', $at($pillar));
        $this->assertSame('product:silver-communion-cups', $at($cupsPoster));

        // The storefront now gets each product's own story.
        $cups = $this->getJson('/api/v1/site/content?placement=' . urlencode('product:silver-communion-cups'))
            ->assertOk()->json('data');
        $this->assertSame('Silver Communion Cups', $cups['product_poster'][0]['title']);
        $this->assertArrayNotHasKey('product_pillar', $cups);
        $tray = $this->getJson('/api/v1/site/content?placement=' . urlencode('product:golden-communion-tray'))
            ->assertOk()->json('data');
        $this->assertStringStartsWith('Golden Communion Tray', $tray['product_poster'][0]['title']);
    }

    public function test_links_written_before_the_cleanup_follow_the_product(): void
    {
        $this->seedTrayAndCupsAfterCleanup();
        // The homepage slide advertises the tray; its link was typed when the
        // tray's address was /product/silver-communion-cups.
        $slide = $this->pageBlock('homepage', 'home_hero', "The Lord's Table, complete", now()->subDays(5), [
            'sort_order' => 2, 'link_url' => '/product/silver-communion-cups',
        ]);
        // A link typed AFTER the cleanup means today's cups, and stays.
        $later = $this->pageBlock('homepage', 'home_promo', 'Cups for every tray', now(), [
            'link_url' => '/product/silver-communion-cups',
        ]);

        $this->runMigration('2026_31_07_000004_product_pages_follow_slug_renames.php');

        $this->assertSame('/product/golden-communion-tray', DB::table('banners')->where('id', $slide)->value('link_url'));
        $this->assertSame('/product/silver-communion-cups', DB::table('banners')->where('id', $later)->value('link_url'));
    }

    public function test_content_created_since_the_cleanup_and_pages_with_their_own_content_are_left_alone(): void
    {
        $this->seedTrayAndCupsAfterCleanup();
        // Staff wrote the cups a page AFTER the cleanup, at its real address.
        $fresh = $this->pageBlock('product:silver-communion-cups', 'product_poster', 'Silver cups, stack of forty', now());
        // The tray already has a page of its own; an old stranded block must
        // not be merged into it.
        $own = $this->pageBlock('product:golden-communion-tray', 'product_poster', 'The golden tray', now());
        $old = $this->pageBlock('product:silver-communion-cups', 'product_feature', 'Stackable', now()->subDays(5));

        $this->runMigration('2026_31_07_000004_product_pages_follow_slug_renames.php');

        $at = fn (int $id) => DB::table('banners')->where('id', $id)->value('placement');
        $this->assertSame('product:silver-communion-cups', $at($fresh));
        $this->assertSame('product:golden-communion-tray', $at($own));
        $this->assertSame('product:silver-communion-cups', $at($old)); // logged, not moved
    }

    public function test_page_content_migration_is_a_no_op_where_the_cleanup_renamed_nothing(): void
    {
        // No redirect rows = the cleanup had nothing to rename in this database.
        $this->makeProduct('XYULGK29K-5D98', 'golden-communion-tray', 'Golden Communion Tray');
        $block = $this->pageBlock('product:silver-communion-cups', 'product_poster', 'Something', now()->subDays(5));

        $this->runMigration('2026_31_07_000004_product_pages_follow_slug_renames.php');

        $this->assertSame('product:silver-communion-cups', DB::table('banners')->where('id', $block)->value('placement'));
    }

    public function test_generated_page_copy_never_states_stock_or_price(): void
    {
        $product = $this->makeProduct('SKU-TRAY', 'test-tray', 'Test Communion Tray');
        DB::table('product_images')->insert([
            'product_id' => $product->id, 'image_url' => 'https://example.test/tray.jpg',
            'is_primary' => true, 'sort_order' => 1, 'created_at' => now(), 'updated_at' => now(),
        ]);
        DB::table('product_prices')->insert([
            'product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 22000,
            'created_at' => now(), 'updated_at' => now(),
        ]);

        $this->artisan('products:seed-pages', ['--apply' => true, '--slug' => 'test-tray'])->assertSuccessful();

        $copy = DB::table('banners')->where('placement', 'product:test-tray')->get()
            ->map(fn ($b) => "{$b->title} {$b->subtitle}")->implode(' ');
        $this->assertNotSame('', trim($copy));
        $this->assertStringNotContainsStringIgnoringCase('in stock', $copy);
        $this->assertStringNotContainsString('22,000', $copy);
        $this->assertDoesNotMatchRegularExpression('/KES\s*\d/', $copy);
    }

    // ── 2026_31_07_000005: the chalice's address, and the shop banner ──

    private const CHALICE_MIGRATION = '2026_31_07_000005_chalice_address_and_shop_banner.php';
    private const CHALICE_NEW = 'golden-chalice-cup-with-paten-set';

    /** The Shop Page Hero as 2026_26_07_000001 seeded it, with the owner's own picture. */
    private function seededShopHero(array $extra = []): int
    {
        return $this->pageBlock('shop', 'shop_hero', 'Is the sanctuary ready?', now()->subMonths(4), array_merge([
            'subtitle'  => 'Communion ware, fresh hosts and seasonal vestments — order early for guaranteed delivery before Holy Week.',
            'image_url' => 'https://hub.example.test/storage/banners/owner-upload.webp',
            'link_text' => 'Shop the set',
            'link_url'  => '/product/chalice-royale',
            'styles'    => json_encode(['eyebrow' => 'Easter is coming.', 'theme' => 'light']),
        ], $extra));
    }

    public function test_the_chalice_moves_to_its_real_name_and_everything_follows(): void
    {
        $chalice = $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');
        $other   = $this->makeProduct('COM-CCG-001', 'chalice-cup-gold-coated-stainless-steel', 'Chalice Cup');
        $poster  = $this->pageBlock('product:chalice-royale', 'product_poster', 'Set for communion.', now()->subMonths(3));
        $chapter = $this->pageBlock('product:chalice-royale', 'product_chapter', 'The matching set', now()->subDay());
        $theirs  = $this->pageBlock('product:chalice-cup-gold-coated-stainless-steel', 'product_poster', 'Another cup', now()->subDay());
        $hero    = $this->pageBlock('homepage', 'home_hero', 'Everything the altar calls for', now()->subMonths(4), ['link_url' => '/product/chalice-royale']);
        $tray    = $this->pageBlock('homepage', 'home_hero', "The Lord's Table", now()->subMonths(4), ['link_url' => '/product/golden-communion-tray']);

        $this->runMigration(self::CHALICE_MIGRATION);

        $this->assertSame(self::CHALICE_NEW, $chalice->fresh()->slug);
        $this->assertSame('chalice-cup-gold-coated-stainless-steel', $other->fresh()->slug);
        $this->assertDatabaseHas('product_slug_redirects', ['old_slug' => 'chalice-royale', 'product_id' => $chalice->id]);

        // Its page content came with it; another product's did not move.
        foreach ([$poster, $chapter] as $id) {
            $this->assertSame('product:' . self::CHALICE_NEW, DB::table('banners')->where('id', $id)->value('placement'));
        }
        $this->assertSame('product:chalice-cup-gold-coated-stainless-steel', DB::table('banners')->where('id', $theirs)->value('placement'));

        // Links to the old address follow; other links are untouched.
        $this->assertSame('/product/' . self::CHALICE_NEW, DB::table('banners')->where('id', $hero)->value('link_url'));
        $this->assertSame('/product/golden-communion-tray', DB::table('banners')->where('id', $tray)->value('link_url'));

        // Old links and in-flight carts still resolve.
        $old = $this->getJson('/api/v1/products/chalice-royale')->assertOk();
        $this->assertSame(self::CHALICE_NEW, $old->json('product.slug'));
        $this->assertSame('chalice-royale', $old->json('product.redirected_from'));
        $this->assertNull($this->getJson('/api/v1/products/' . self::CHALICE_NEW)->assertOk()->json('product.redirected_from'));

        $cart = $this->postJson('/api/v1/storefront/orders', [
            'items' => [['slug' => 'chalice-royale', 'quantity' => 1]],
        ])->assertStatus(422);
        $this->assertArrayNotHasKey('items.0.slug', $cart->json('errors'));
    }

    public function test_the_chalice_migration_twice_changes_nothing_more(): void
    {
        $chalice = $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');
        $this->pageBlock('product:chalice-royale', 'product_poster', 'Set for communion.', now()->subMonths(3));
        $banner = $this->seededShopHero();

        $this->runMigration(self::CHALICE_MIGRATION);
        $after = [
            DB::table('products')->where('id', $chalice->id)->value('slug'),
            DB::table('product_slug_redirects')->orderBy('id')->get(['old_slug', 'product_id'])->toJson(),
            DB::table('banners')->orderBy('id')->get(['placement', 'title', 'subtitle', 'link_url', 'link_text', 'styles'])->toJson(),
        ];

        $this->runMigration(self::CHALICE_MIGRATION);

        $this->assertSame($after, [
            DB::table('products')->where('id', $chalice->id)->value('slug'),
            DB::table('product_slug_redirects')->orderBy('id')->get(['old_slug', 'product_id'])->toJson(),
            DB::table('banners')->orderBy('id')->get(['placement', 'title', 'subtitle', 'link_url', 'link_text', 'styles'])->toJson(),
        ]);
        $this->assertSame(1, DB::table('product_slug_redirects')->where('old_slug', 'chalice-royale')->count());
        $this->assertNotNull($banner);
    }

    public function test_the_chalice_stays_put_when_its_new_address_is_taken(): void
    {
        $chalice = $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');
        // A soft-deleted product still holds the slug: the unique index counts it.
        $squatter = $this->makeProduct('OLD-1', self::CHALICE_NEW, 'An archived duplicate');
        DB::table('products')->where('id', $squatter->id)->update(['deleted_at' => now()]);
        $poster = $this->pageBlock('product:chalice-royale', 'product_poster', 'Set for communion.', now()->subMonths(3));
        $hero   = $this->pageBlock('homepage', 'home_hero', 'Altar', now()->subMonths(4), ['link_url' => '/product/chalice-royale']);

        $this->runMigration(self::CHALICE_MIGRATION);

        $this->assertSame('chalice-royale', $chalice->fresh()->slug);
        $this->assertDatabaseMissing('product_slug_redirects', ['old_slug' => 'chalice-royale']);
        $this->assertSame('product:chalice-royale', DB::table('banners')->where('id', $poster)->value('placement'));
        $this->assertSame('/product/chalice-royale', DB::table('banners')->where('id', $hero)->value('link_url'));
    }

    public function test_the_chalice_migration_is_a_no_op_on_an_empty_database(): void
    {
        $bystander = $this->makeProduct('COM-CCG-001', 'chalice-cup-gold-coated-stainless-steel', 'Chalice Cup');
        $block = $this->pageBlock('shop', 'shop_hero', 'Our own headline', now()->subDay(), ['link_url' => '/shop']);

        $this->runMigration(self::CHALICE_MIGRATION);

        $this->assertSame('chalice-cup-gold-coated-stainless-steel', $bystander->fresh()->slug);
        $this->assertSame(0, DB::table('product_slug_redirects')->count());
        $this->assertSame('Our own headline', DB::table('banners')->where('id', $block)->value('title'));
    }

    public function test_the_seeded_easter_banner_becomes_evergreen_and_keeps_its_picture(): void
    {
        $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');
        $id = $this->seededShopHero();

        $this->runMigration(self::CHALICE_MIGRATION);

        $b = DB::table('banners')->where('id', $id)->first();
        $styles = json_decode($b->styles, true);
        $copy = "{$styles['eyebrow']} {$b->title} {$b->subtitle} {$b->link_text}";

        foreach (['Easter', 'Holy Week', 'guaranteed', 'sanctuary ready'] as $stale) {
            $this->assertStringNotContainsStringIgnoringCase($stale, $copy);
        }
        // No price and no stock claim typed into the new words either.
        $this->assertDoesNotMatchRegularExpression('/KES|\d{3}|in stock/i', $copy);
        $this->assertSame('/category/communion-elements', $b->link_url);
        $this->assertSame('Shop communion', $b->link_text);
        // What the owner set is kept: the uploaded picture and the theme.
        $this->assertSame('https://hub.example.test/storage/banners/owner-upload.webp', $b->image_url);
        $this->assertSame('light', $styles['theme']);

        // The storefront reads it through the public content endpoint.
        $res = $this->getJson('/api/v1/site/content?placement=shop')->assertOk();
        $this->assertSame($b->title, $res->json('data.shop_hero.0.title'));
        $this->assertSame("The Lord's Table.", $res->json('data.shop_hero.0.styles.eyebrow'));
    }

    public function test_a_shop_banner_the_owner_rewrote_is_left_exactly_as_found(): void
    {
        $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');
        $retitled  = $this->seededShopHero(['title' => 'Advent is here.', 'link_url' => '/shop']);
        $newEyebrow = $this->seededShopHero(['sort_order' => 2, 'link_url' => '/shop',
            'styles' => json_encode(['eyebrow' => 'Christmas orders close 15 December', 'theme' => 'light'])]);
        $before = DB::table('banners')->whereIn('id', [$retitled, $newEyebrow])->orderBy('id')
            ->get(['title', 'subtitle', 'link_url', 'link_text', 'styles'])->toJson();

        $this->runMigration(self::CHALICE_MIGRATION);

        $this->assertSame($before, DB::table('banners')->whereIn('id', [$retitled, $newEyebrow])->orderBy('id')
            ->get(['title', 'subtitle', 'link_url', 'link_text', 'styles'])->toJson());
    }

    public function test_a_button_the_owner_re_pointed_is_kept_when_the_words_are_refreshed(): void
    {
        $id = $this->seededShopHero(['link_url' => '/category/clergy-apparel', 'link_text' => 'See the vestments']);

        $this->runMigration(self::CHALICE_MIGRATION);

        $b = DB::table('banners')->where('id', $id)->first();
        $this->assertSame('Everything for Communion, in one order.', $b->title);
        $this->assertSame('/category/clergy-apparel', $b->link_url);
        $this->assertSame('See the vestments', $b->link_text);
    }

    public function test_rolling_back_restores_the_address_but_not_the_easter_wording(): void
    {
        $chalice = $this->makeProduct('SF-CHL-01', 'chalice-royale', 'Golden Chalice Cup with Paten Set');
        $poster  = $this->pageBlock('product:chalice-royale', 'product_poster', 'Set for communion.', now()->subMonths(3));
        $hero    = $this->pageBlock('homepage', 'home_hero', 'Altar', now()->subMonths(4), ['link_url' => '/product/chalice-royale']);
        $banner  = $this->seededShopHero();

        $migration = include database_path('migrations/' . self::CHALICE_MIGRATION);
        $migration->up();
        $migration->down();

        $this->assertSame('chalice-royale', $chalice->fresh()->slug);
        $this->assertDatabaseMissing('product_slug_redirects', ['old_slug' => 'chalice-royale']);
        $this->assertSame('product:chalice-royale', DB::table('banners')->where('id', $poster)->value('placement'));
        $this->assertSame('/product/chalice-royale', DB::table('banners')->where('id', $hero)->value('link_url'));
        $this->assertSame('Everything for Communion, in one order.', DB::table('banners')->where('id', $banner)->value('title'));
        $this->getJson('/api/v1/products/chalice-royale')->assertOk();
    }

    // ── 2026_31_07_000006: the Lord's Table slide, without a stale price or season ──

    private const SLIDE_MIGRATION = '2026_31_07_000006_lords_table_slide_drops_stale_price_and_season.php';

    public function test_the_lords_table_slide_loses_the_stale_price_and_season_and_keeps_every_other_word(): void
    {
        // Exactly as production holds them (2026-11-30): the owner's re-worded
        // hero slide, double space and capitals included, and the seeded promo.
        $hero = $this->pageBlock('homepage', 'home_hero', "The Lord's Table, *complete*  Set", now()->subMonths(4), [
            'subtitle'  => 'Golden Communion Tray — one Tray Set, one delivery, ready before Holy Week. From KES 35,000.  We deliver Across the WORLD!',
            'image_url' => 'https://hub.example.test/storage/banners/owner-upload.webp',
            'link_url'  => '/product/golden-communion-tray', 'link_text' => 'Shop Now',
            'styles'    => json_encode(['eyebrow' => 'Holy Week Offer', 'theme' => 'light']),
        ]);
        $promo = $this->pageBlock('homepage', 'home_promo', "The Lord's Table, *complete*.", now()->subMonths(4), [
            'subtitle' => 'Golden Communion Tray — one set, one delivery, ready before Holy Week. From KES 35,000. We deliver across the world.',
            'link_url' => '/product/golden-communion-tray', 'link_text' => 'Shop the set',
            'styles'   => json_encode(['eyebrow' => 'Holy Week Offer', 'theme' => 'light']),
        ]);

        $this->runMigration(self::SLIDE_MIGRATION);

        $h = DB::table('banners')->where('id', $hero)->first();
        $p = DB::table('banners')->where('id', $promo)->first();

        $this->assertSame('Golden Communion Tray — one Tray Set, one delivery. We deliver Across the WORLD!', $h->subtitle);
        $this->assertSame('Golden Communion Tray — one set, one delivery. We deliver across the world.', $p->subtitle);
        foreach ([$h, $p] as $b) {
            $this->assertSame(['eyebrow' => 'Communion', 'theme' => 'light'], json_decode($b->styles, true));
            $this->assertSame('/product/golden-communion-tray', $b->link_url);
            // No price of any kind is left typed into the block.
            $this->assertDoesNotMatchRegularExpression('/KES|\d{2},\d{3}|Holy Week/', "{$b->title} {$b->subtitle} {$b->styles}");
        }
        // Title, picture and button are the owner's and are untouched.
        $this->assertSame("The Lord's Table, *complete*  Set", $h->title);
        $this->assertSame('https://hub.example.test/storage/banners/owner-upload.webp', $h->image_url);
        $this->assertSame('Shop Now', $h->link_text);

        // The storefront reads it through the public content endpoint.
        $slide = collect($this->getJson('/api/v1/site/content?placement=homepage')->assertOk()->json('data.home_hero'))
            ->firstWhere('id', $hero);
        $this->assertSame($h->subtitle, $slide['subtitle']);
        $this->assertSame('Communion', $slide['styles']['eyebrow']);

        // A second run changes nothing.
        $before = DB::table('banners')->orderBy('id')->get(['title', 'subtitle', 'styles', 'updated_at'])->toJson();
        $this->travel(5)->minutes();
        $this->runMigration(self::SLIDE_MIGRATION);
        $this->assertSame($before, DB::table('banners')->orderBy('id')->get(['title', 'subtitle', 'styles', 'updated_at'])->toJson());
    }

    public function test_the_slide_migration_leaves_every_other_block_and_every_real_price_alone(): void
    {
        $at = now()->subMonths(2);
        $untouched = [
            // Other homepage slides, including one whose text happens to hold two spaces.
            $this->pageBlock('homepage', 'home_hero', 'Tailored for the *pulpit*', $at, [
                'subtitle' => 'Preaching gowns and cassocks — ready in 5–7 days,  shipped across the world.',
                'styles'   => json_encode(['eyebrow' => 'Made to Measure', 'theme' => 'slate'])]),
            // A different, current price the owner typed on a homepage slide.
            $this->pageBlock('homepage', 'home_promo', 'Altar wine', $at, [
                'subtitle' => 'From KES 1,350 a bottle.', 'styles' => json_encode(['eyebrow' => 'Advent Offer'])]),
            // The same stale words anywhere but the homepage hero and promo slots.
            $this->pageBlock('shop', 'shop_hero', 'Shop', $at, [
                'subtitle' => 'Ready before Holy Week. From KES 35,000.', 'styles' => json_encode(['eyebrow' => 'Holy Week Offer'])]),
            $this->pageBlock('product:golden-communion-tray', 'product_chapter', 'Colour', $at, [
                'subtitle' => 'From Lenten purple to Easter white.', 'styles' => json_encode(['eyebrow' => 'Liturgical Colour'])]),
            // A homepage block with no text and no styles at all.
            $this->pageBlock('homepage', 'home_hero', 'Bare', $at),
        ];
        $product = $this->makeProduct('XYULGK29K-5D98', 'golden-communion-tray', 'Golden Communion Tray');
        DB::table('product_prices')->insert([
            'product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 22000,
            'created_at' => $at, 'updated_at' => $at,
        ]);
        $snapshot = fn () => [
            DB::table('banners')->whereIn('id', $untouched)->orderBy('id')->get()->toJson(),
            DB::table('product_prices')->orderBy('id')->get()->toJson(),
        ];
        $before = $snapshot();

        $this->runMigration(self::SLIDE_MIGRATION);

        $this->assertSame($before, $snapshot());
    }

    public function test_a_stale_label_alone_or_a_stale_sentence_alone_is_still_corrected(): void
    {
        $labelOnly = $this->pageBlock('homepage', 'home_promo', 'Hosts', now()->subMonth(), [
            'subtitle' => 'Fresh hosts, baked weekly.', 'styles' => json_encode(['eyebrow' => 'Holy Week Offer', 'theme' => 'navy'])]);
        $textOnly = $this->pageBlock('homepage', 'home_hero', 'Trays', now()->subMonth(), [
            'subtitle' => 'Stackable trays. From KES 35,000', 'styles' => json_encode(['eyebrow' => 'Our best'])]);

        $this->runMigration(self::SLIDE_MIGRATION);

        $a = DB::table('banners')->where('id', $labelOnly)->first();
        $this->assertSame('Fresh hosts, baked weekly.', $a->subtitle);
        $this->assertSame(['eyebrow' => 'Communion', 'theme' => 'navy'], json_decode($a->styles, true));

        $b = DB::table('banners')->where('id', $textOnly)->first();
        $this->assertSame('Stackable trays.', $b->subtitle);
        $this->assertSame(['eyebrow' => 'Our best'], json_decode($b->styles, true));
    }
}
