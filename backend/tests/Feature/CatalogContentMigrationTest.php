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
}
