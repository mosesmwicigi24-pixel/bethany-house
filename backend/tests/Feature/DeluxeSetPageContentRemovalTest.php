<?php

namespace Tests\Feature;

use App\Models\Product;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

/**
 * 2026_31_07_000007 takes down the generated page content of the
 * "Communion Ware Deluxe Set", a product that was never created — and only
 * that. The migration is a no-op against the empty test database during
 * RefreshDatabase; these tests re-run its up() against rows mirroring
 * production.
 */
class DeluxeSetPageContentRemovalTest extends TestCase
{
    use RefreshDatabase;

    private const FILE = '2026_31_07_000007_delete_deluxe_set_page_content.php';

    private function migration()
    {
        return include database_path('migrations/' . self::FILE);
    }

    private function block(string $placement, string $position, string $title, ?string $subtitle = null): int
    {
        $at = now()->subMonths(3);

        return DB::table('banners')->insertGetId([
            'placement' => $placement, 'position' => $position, 'sort_order' => 1,
            'title' => $title, 'subtitle' => $subtitle, 'is_active' => true,
            'created_at' => $at, 'updated_at' => $at,
        ]);
    }

    public function test_the_deluxe_set_page_content_is_taken_down_and_nothing_else_is(): void
    {
        $poster = $this->block('product:communion-ware-deluxe', 'product_poster',
            'The Communion Ware Deluxe Set, Done Properly', 'In stock · ships nationwide  |  KES 35,000');
        $pillar = $this->block('product:communion-ware-deluxe', 'product_pillar', 'Ready to ship');
        $tray   = $this->block('product:golden-communion-tray', 'product_poster', "Golden Communion Tray for the Lord's Table");
        $hero   = $this->block('homepage', 'home_hero', "The Lord's Table");
        $near   = $this->block('product:communion-ware-deluxe-2', 'product_poster', 'A different address');

        $this->migration()->up();

        foreach ([$poster, $pillar] as $id) {
            $row = DB::table('banners')->where('id', $id)->first();
            $this->assertNotNull($row->deleted_at);
            $this->assertFalse((bool) $row->is_active);
        }
        foreach ([$tray, $hero, $near] as $id) {
            $row = DB::table('banners')->where('id', $id)->first();
            $this->assertNull($row->deleted_at);
            $this->assertTrue((bool) $row->is_active);
        }

        // The public content endpoint no longer serves a word of it.
        $res = $this->getJson('/api/v1/site/content?placement=product:communion-ware-deluxe')->assertOk();
        $this->assertStringNotContainsString('35,000', json_encode($res->json()));
        $this->assertStringNotContainsString('Deluxe', json_encode($res->json()));
        // …and the tray's own page is still served.
        $this->assertSame("Golden Communion Tray for the Lord's Table",
            $this->getJson('/api/v1/site/content?placement=product:golden-communion-tray')->assertOk()->json('data.product_poster.0.title'));
    }

    public function test_running_it_twice_changes_nothing_more_and_rolling_back_restores_the_blocks(): void
    {
        $poster = $this->block('product:communion-ware-deluxe', 'product_poster', 'Deluxe');

        $this->migration()->up();
        $first = DB::table('banners')->where('id', $poster)->first();
        $this->travel(10)->minutes();
        $this->migration()->up();
        $this->assertEquals($first, DB::table('banners')->where('id', $poster)->first());

        $this->migration()->down();
        $back = DB::table('banners')->where('id', $poster)->first();
        $this->assertNull($back->deleted_at);
        $this->assertTrue((bool) $back->is_active);
    }

    public function test_page_content_is_left_alone_if_a_real_product_holds_that_address(): void
    {
        Product::factory()->create(['sku' => 'COM-DLX-001', 'slug' => 'communion-ware-deluxe', 'status' => 'active', 'published_at' => now()->subDay()]);
        $poster = $this->block('product:communion-ware-deluxe', 'product_poster', 'A real set');

        $this->migration()->up();

        $this->assertNull(DB::table('banners')->where('id', $poster)->value('deleted_at'));
    }

    public function test_an_unpublished_leftover_record_does_not_keep_the_content_alive(): void
    {
        // What production may still hold: a draft, an archived row, or one not yet published.
        $draft    = Product::factory()->create(['sku' => 'SF-DLX-01', 'slug' => 'communion-ware-deluxe', 'status' => 'draft', 'published_at' => null]);
        $poster   = $this->block('product:communion-ware-deluxe', 'product_poster', 'Deluxe', 'KES 35,000');

        $this->migration()->up();

        $this->assertNotNull(DB::table('banners')->where('id', $poster)->value('deleted_at'));
        // The product record itself is not this migration's to touch.
        $this->assertSame('draft', $draft->fresh()->status);
        $this->assertNull($draft->fresh()->deleted_at);

        DB::table('banners')->where('id', $poster)->update(['deleted_at' => null, 'is_active' => true]);
        DB::table('products')->where('id', $draft->id)->update(['status' => 'active', 'published_at' => now()->addWeek()]);
        $this->migration()->up();
        $this->assertNotNull(DB::table('banners')->where('id', $poster)->value('deleted_at'), 'scheduled for later is not published');
    }

    public function test_it_is_a_no_op_on_a_database_without_those_blocks(): void
    {
        $other = $this->block('homepage', 'home_hero', 'Welcome');
        $live = DB::table('banners')->whereNull('deleted_at')->count(); // seeded blocks included

        $this->migration()->up();

        $this->assertSame($live, DB::table('banners')->whereNull('deleted_at')->count());
        $this->assertNull(DB::table('banners')->where('id', $other)->value('deleted_at'));
    }
}
