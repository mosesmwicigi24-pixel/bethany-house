<?php

namespace Tests\Feature;

use App\Jobs\DeliverNeemaEvent;
use App\Models\ApprovalRequest;
use App\Models\ChangeProposal;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductVariant;
use App\Models\User;
use App\Services\CurrencyPricing;
use App\Support\ReportingCurrency;
use Illuminate\Foundation\Testing\RefreshDatabaseState;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Facades\Queue;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

class VariantPriceNotificationTest extends TestCase
{
    private bool $isolatedDatabaseReady = false;

    // Real commits are essential: RefreshDatabase wraps the test in a
    // transaction, hiding bugs in the after-commit notification contract.
    // DatabaseMigrations is also unsuitable here: rolling back the entire
    // history invokes legacy down migrations and can leave a partial schema.
    protected function setUp(): void
    {
        parent::setUp();
        $database = (string) DB::connection()->getDatabaseName();
        if (!app()->environment('testing') || !preg_match('/^(test(?:ing)?|test_.+|.+_test(?:ing)?)$/i', $database)) {
            throw new \RuntimeException('Refusing to reset a database that is not explicitly named for tests.');
        }
        Artisan::call('migrate:fresh', ['--force' => true]);
        $this->isolatedDatabaseReady = true;
    }

    protected function tearDown(): void
    {
        try {
            // Leave even following non-transactional tests a clean database.
            if ($this->isolatedDatabaseReady) {
                Artisan::call('migrate:fresh', ['--force' => true]);
            }
        } finally {
            // Previous RefreshDatabase users may have set this static flag;
            // ensure the next one rebuilds and owns its transaction normally.
            RefreshDatabaseState::$migrated = false;
            parent::tearDown();
        }
    }

    public function test_direct_and_approved_changes_notify_after_commit_but_pending_and_rollback_do_not(): void
    {
        Notification::fake();
        Artisan::call('permission:sync');
        DB::table('currencies')->update(['is_active' => false]);
        DB::table('currencies')->updateOrInsert(['code' => 'KES'], [
            'name' => 'KES', 'symbol' => 'KES', 'exchange_rate' => 1,
            'reporting_rate_to_kes' => 1, 'is_base' => true, 'is_active' => true, 'priced_from' => null,
        ]);
        CurrencyPricing::forget();
        ReportingCurrency::forget();
        $person = static function (string $role): User {
            $user = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
            $user->assignRole(Role::findByName($role, 'sanctum'));
            return $user->fresh();
        };
        $owner = $person('super_admin');
        $admin = $person('admin');
        $finance = $person('finance_manager');
        $product = Product::factory()->create();
        ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 10000, 'cost_price' => 6000]);
        $variant = ProductVariant::create(['product_id' => $product->id, 'sku' => 'NOTIFY-A', 'variant_name' => 'Notify', 'attributes' => [], 'is_active' => true]);
        ProductPrice::create(['product_id' => $product->id, 'product_variant_id' => $variant->id, 'currency_code' => 'KES', 'regular_price' => 10000, 'cost_price' => 6000]);
        Cache::flush();
        config(['services.storefront.url' => 'https://storefront.test', 'services.storefront.revalidate_secret' => 'test-secret',
            'services.neema.url' => 'https://neema.test', 'services.neema.events_secret' => 'test-secret']);
        Queue::fake();
        $seenPrices = [];
        Http::fake(function () use ($variant, &$seenPrices) {
            $this->assertSame(0, DB::transactionLevel(), 'Downstream must only be notified after commit.');
            $seenPrices[] = (float) ProductPrice::where('product_variant_id', $variant->id)->where('currency_code', 'KES')->value('regular_price');
            return Http::response([], 200);
        });
        $endpoint = "/api/v1/admin/products/{$product->id}/variants/{$variant->id}";

        Sanctum::actingAs($owner);
        $this->putJson($endpoint, ['price_override' => ['mode' => 'custom', 'kes_price' => 10500]])->assertOk();
        $this->assertSame([10500.0], $seenPrices);
        Queue::assertPushed(DeliverNeemaEvent::class, 1);

        Sanctum::actingAs($admin);
        $this->putJson($endpoint, ['price_override' => ['mode' => 'custom', 'kes_price' => 13000]])->assertOk();
        $this->assertSame([10500.0], $seenPrices);
        Queue::assertPushed(DeliverNeemaEvent::class, 1);
        $proposal = ChangeProposal::where('event', 'variant_price_override')->latest('id')->firstOrFail();
        $request = ApprovalRequest::where('event', $proposal->event)->where('approvable_id', $proposal->id)->latest('version')->firstOrFail();
        Sanctum::actingAs($finance);
        $this->postJson("/api/v1/admin/approvals/{$request->id}/sign", ['approvable_id' => $request->approvable_id, 'version' => $request->version])->assertOk();
        $this->assertSame([10500.0, 13000.0], $seenPrices);
        Queue::assertPushed(DeliverNeemaEvent::class, 2);

        // A genuine metadata-only edit remains observable after its commit.
        Cache::flush();
        Sanctum::actingAs($owner);
        $this->putJson($endpoint, ['variant_name' => 'Updated variant'])->assertOk();
        $this->assertSame([10500.0, 13000.0, 13000.0], $seenPrices);
        Queue::assertPushed(DeliverNeemaEvent::class, 3);

        // Both a metadata change and a direct price change may occur in the
        // same transaction. Neither may notify if the outer transaction rolls back.
        Cache::flush();
        DB::beginTransaction();
        Sanctum::actingAs($owner);
        $this->putJson($endpoint, ['variant_name' => 'Rolled back', 'price_override' => ['mode' => 'custom', 'kes_price' => 13050]])->assertOk();
        $this->assertSame([10500.0, 13000.0, 13000.0], $seenPrices);
        DB::rollBack();
        $this->assertSame([10500.0, 13000.0, 13000.0], $seenPrices);
        Queue::assertPushed(DeliverNeemaEvent::class, 3);
        $this->assertSame('Updated variant', $variant->fresh()->variant_name);
        $this->assertEquals(13000, (float) ProductPrice::where('product_variant_id', $variant->id)->where('currency_code', 'KES')->value('regular_price'));
    }
}
