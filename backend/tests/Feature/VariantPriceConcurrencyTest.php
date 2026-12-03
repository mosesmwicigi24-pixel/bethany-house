<?php

namespace Tests\Feature;

use App\Models\ApprovalRequest;
use App\Models\ApprovalSignature;
use App\Models\ChangeProposal;
use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductVariant;
use App\Models\User;
use App\Services\Approvals\ProposalService;
use App\Services\CurrencyPricing;
use App\Support\ReportingCurrency;
use Illuminate\Foundation\Testing\RefreshDatabaseState;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;
use Spatie\Permission\Models\Role;
use Symfony\Component\Process\Process;
use Tests\TestCase;

/** Real competing sessions, not a simulation of a lock or interleaving. */
class VariantPriceConcurrencyTest extends TestCase
{
    private bool $databaseReady = false;
    private Product $product;
    private ProductVariant $variant;
    private ProductVariant $sibling;
    private User $owner;
    private User $admin;
    private User $finance;

    protected function setUp(): void
    {
        parent::setUp();
        $database = (string) DB::connection()->getDatabaseName();
        if (!app()->environment('testing') || !preg_match('/^(test(?:ing)?|test_.+|.+_test(?:ing)?)$/i', $database)) {
            throw new \RuntimeException('Refusing to reset a database that is not explicitly named for tests.');
        }
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('Requires PostgreSQL row locks.');
        Artisan::call('migrate:fresh', ['--force' => true]);
        $this->databaseReady = true;
        Notification::fake();
        Artisan::call('permission:sync');
        DB::table('currencies')->update(['is_active' => false]);
        foreach ([['KES', 1, 1, true], ['USD', .01, 100, false]] as [$code, $rate, $reporting, $base]) {
            DB::table('currencies')->updateOrInsert(['code' => $code], ['name' => $code, 'symbol' => $code,
                'exchange_rate' => $rate, 'reporting_rate_to_kes' => $reporting, 'is_base' => $base,
                'is_active' => true, 'priced_from' => null]);
        }
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $this->owner = $this->person('super_admin');
        $this->admin = $this->person('admin');
        $this->finance = $this->person('finance_manager');
        $this->product = Product::factory()->create();
        foreach ([['KES', 10000, 6000], ['USD', 100, null]] as [$code, $price, $cost]) {
            ProductPrice::create(['product_id' => $this->product->id, 'currency_code' => $code, 'regular_price' => $price, 'cost_price' => $cost]);
        }
        $this->variant = $this->variant('CONCURRENT-A');
        $this->sibling = $this->variant('CONCURRENT-B');
        foreach ([$this->variant, $this->sibling] as $variant) {
            foreach ([['KES', 10000, 6000], ['USD', 100, null]] as [$code, $price, $cost]) {
                ProductPrice::create(['product_id' => $this->product->id, 'product_variant_id' => $variant->id,
                    'currency_code' => $code, 'regular_price' => $price, 'cost_price' => $cost]);
            }
        }
    }

    protected function tearDown(): void
    {
        try {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($this->databaseReady) Artisan::call('migrate:fresh', ['--force' => true]);
        } finally {
            RefreshDatabaseState::$migrated = false;
            parent::tearDown();
        }
    }

    private function person(string $role): User
    {
        $user = User::factory()->create(['status' => 'active', 'user_type' => 'staff']);
        $user->assignRole(Role::findByName($role, 'sanctum'));
        return $user->fresh();
    }

    private function variant(string $sku): ProductVariant
    {
        return ProductVariant::create(['product_id' => $this->product->id, 'sku' => $sku,
            'variant_name' => $sku, 'attributes' => [], 'is_active' => true]);
    }

    private function worker(string $operation, int $subject, int $actor, float $price = 0): array
    {
        $tag = 'variant-test-' . bin2hex(random_bytes(8));
        $connection = DB::connection()->getConfig();
        $process = new Process([PHP_BINARY, base_path('tests/Support/variant_price_concurrency_worker.php'),
            $tag, $operation, (string) $subject, (string) $actor, (string) $price], base_path(), [
            'APP_ENV' => 'testing', 'DB_CONNECTION' => 'pgsql', 'DB_HOST' => $connection['host'],
            'DB_PORT' => (string) $connection['port'], 'DB_DATABASE' => $connection['database'],
            'DB_USERNAME' => $connection['username'], 'DB_PASSWORD' => $connection['password'],
            'CACHE_STORE' => 'array', 'MAIL_MAILER' => 'array', 'QUEUE_CONNECTION' => 'sync',
        ], null, 45);
        $process->start();
        return [$process, $tag];
    }

    private function awaitProductLock(Process $process, string $tag): void
    {
        $deadline = microtime(true) + 20;
        $holder = (int) DB::selectOne('SELECT pg_backend_pid() AS pid')->pid;
        $waiting = null;
        do {
            // Statistics snapshots can otherwise stay cached until the end of
            // this transaction, obscuring the worker's later lock wait.
            DB::statement('SELECT pg_stat_clear_snapshot()');
            $waiting = DB::selectOne('SELECT pid, state, wait_event_type, wait_event, query, CASE WHEN ? = ANY(pg_blocking_pids(pid)) THEN 1 ELSE 0 END AS blocked_by_holder FROM pg_stat_activity WHERE application_name = ?', [$holder, $tag]);
            if ($waiting && (int) $waiting->blocked_by_holder === 1 && $waiting->wait_event_type === 'Lock'
                && str_contains(strtolower($waiting->query), 'products')) return;
            if (!$process->isRunning()) $this->fail('Worker exited before reaching the product lock: ' . $process->getOutput() . $process->getErrorOutput());
            usleep(50000);
        } while (microtime(true) < $deadline);
        $this->fail('Worker did not reach the held product lock: ' . json_encode($waiting)
            . ' output=' . $process->getOutput() . ' error=' . $process->getErrorOutput());
    }

    private function workerResult(Process $process): array
    {
        $process->wait();
        $this->assertTrue($process->isSuccessful(), $process->getErrorOutput());
        return json_decode($process->getOutput(), true, 512, JSON_THROW_ON_ERROR);
    }

    private function prices(ProductVariant $variant): array
    {
        return ProductPrice::where('product_variant_id', $variant->id)->whereIn('currency_code', ['KES', 'USD'])
            ->get()->mapWithKeys(fn ($p) => [$p->currency_code => (float) $p->regular_price])->all();
    }

    public function test_parent_sync_wins_over_a_concurrent_approval_built_on_stale_prices(): void
    {
        $proposal = app(ProposalService::class)->propose('variant_price_override', $this->variant->id,
            ['mode' => 'custom', 'kes_price' => 13000], $this->admin);
        $this->assertSame(ChangeProposal::PENDING, $proposal->status);
        $request = ApprovalRequest::where('event', $proposal->event)->where('approvable_id', $proposal->id)->latest('version')->firstOrFail();
        DB::beginTransaction();
        DB::table('products')->where('id', $this->product->id)->lockForUpdate()->first();
        [$process, $tag] = $this->worker('approve', $request->id, $this->finance->id);
        try {
            $this->awaitProductLock($process, $tag);
            foreach (['KES' => 11000, 'USD' => 110] as $code => $price) {
                $parent = ProductPrice::where('product_id', $this->product->id)->whereNull('product_variant_id')->where('currency_code', $code)->firstOrFail();
                $parent->regular_price = $price; $parent->save();
            }
            DB::commit();
            $result = $this->workerResult($process);
            $this->assertSame('refused', $result['outcome'], json_encode($result));
            $this->assertSame(409, $result['status']);
            $this->assertSame('VARIANT_PRICE_STALE', $result['body']['code']);
            $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
            $this->assertEqualsCanonicalizing(['KES' => 11000.0, 'USD' => 110.0], $this->prices($this->variant));
            $this->assertEqualsCanonicalizing(['KES' => 11000.0, 'USD' => 110.0], $this->prices($this->sibling));
            $this->assertSame(ApprovalRequest::PENDING, $request->fresh()->status);
            $this->assertSame(0, ApprovalSignature::where('approval_request_id', $request->id)->count());
        } finally {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($process->isRunning()) $process->stop(1);
        }
    }

    public function test_two_simultaneous_custom_price_changes_cannot_overwrite_each_other(): void
    {
        DB::beginTransaction();
        DB::table('products')->where('id', $this->product->id)->lockForUpdate()->first();
        [$process, $tag] = $this->worker('propose', $this->variant->id, $this->owner->id, 10800);
        try {
            $this->awaitProductLock($process, $tag);
            $first = app(ProposalService::class)->propose('variant_price_override', $this->variant->id,
                ['mode' => 'custom', 'kes_price' => 10500], $this->owner);
            $this->assertSame(ChangeProposal::APPLIED, $first->status);
            DB::commit();
            $result = $this->workerResult($process);
            $this->assertSame('refused', $result['outcome'], json_encode($result));
            $this->assertSame(409, $result['status']);
            $this->assertSame('VARIANT_PRICE_STALE', $result['body']['code']);
            $this->assertSame('custom', $this->variant->fresh()->price_override_mode);
            $this->assertEqualsCanonicalizing(['KES' => 10500.0, 'USD' => 105.0], $this->prices($this->variant));
            $this->assertEqualsCanonicalizing(['KES' => 10000.0, 'USD' => 100.0], $this->prices($this->sibling));
        } finally {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($process->isRunning()) $process->stop(1);
        }
    }

    public function test_new_parent_currency_insert_invalidates_a_waiting_variant_approval(): void
    {
        // EUR exists with a valid rate but is not yet active or priced. This
        // exercises an inserted row, not merely a lock on an existing price.
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false,
            'is_active' => false, 'priced_from' => null]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        $proposal = app(ProposalService::class)->propose('variant_price_override', $this->variant->id,
            ['mode' => 'custom', 'kes_price' => 13000], $this->admin);
        $this->assertSame(ChangeProposal::PENDING, $proposal->status);
        $request = ApprovalRequest::where('event', $proposal->event)->where('approvable_id', $proposal->id)->latest('version')->firstOrFail();
        DB::beginTransaction();
        DB::table('products')->where('id', $this->product->id)->lockForUpdate()->first();
        [$process, $tag] = $this->worker('approve', $request->id, $this->finance->id);
        try {
            $this->awaitProductLock($process, $tag);
            ProductPrice::create(['product_id' => $this->product->id, 'currency_code' => 'EUR', 'regular_price' => 110]);
            DB::commit();
            $result = $this->workerResult($process);
            $this->assertSame('refused', $result['outcome'], json_encode($result));
            $this->assertSame(409, $result['status']);
            $this->assertSame('VARIANT_PRICE_STALE', $result['body']['code']);
            $this->assertSame('inherit', $this->variant->fresh()->price_override_mode);
            foreach ([$this->variant, $this->sibling] as $variant) {
                $this->assertEqualsCanonicalizing(['KES' => 10000.0, 'USD' => 100.0], $this->prices($variant));
                $this->assertNull(ProductPrice::where('product_variant_id', $variant->id)->where('currency_code', 'EUR')->first());
                $this->assertEquals(110, CurrencyPricing::catalogue($this->product->id, $variant->id, 'EUR')['regular_price']);
            }
            $this->assertSame(ApprovalRequest::PENDING, $request->fresh()->status);
            $this->assertSame(0, ApprovalSignature::where('approval_request_id', $request->id)->count());
        } finally {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($process->isRunning()) $process->stop(1);
        }
    }

    public function test_custom_override_committed_before_new_parent_currency_stays_custom(): void
    {
        DB::table('currencies')->updateOrInsert(['code' => 'EUR'], ['name' => 'EUR', 'symbol' => 'EUR',
            'exchange_rate' => .009, 'reporting_rate_to_kes' => 110, 'is_base' => false,
            'is_active' => false, 'priced_from' => null]);
        CurrencyPricing::forget(); ReportingCurrency::forget();
        DB::beginTransaction();
        DB::table('products')->where('id', $this->product->id)->lockForUpdate()->first();
        [$process, $tag] = $this->worker('insert-parent-eur', $this->product->id, $this->owner->id, 110);
        try {
            $this->awaitProductLock($process, $tag);
            $decision = app(ProposalService::class)->propose('variant_price_override', $this->variant->id,
                ['mode' => 'custom', 'kes_price' => 10500], $this->owner);
            $this->assertSame(ChangeProposal::APPLIED, $decision->status);
            DB::commit();
            $result = $this->workerResult($process);
            $this->assertSame('ok', $result['outcome'], json_encode($result));
            $this->assertSame('custom', $this->variant->fresh()->price_override_mode);
            $this->assertEqualsCanonicalizing(['KES' => 10500.0, 'USD' => 105.0], $this->prices($this->variant));
            $this->assertNull(ProductPrice::where('product_variant_id', $this->variant->id)->where('currency_code', 'EUR')->first());
            $this->assertEquals(94.5, CurrencyPricing::catalogue($this->product->id, $this->variant->id, 'EUR')['regular_price']);
            $this->assertNull(ProductPrice::where('product_variant_id', $this->sibling->id)->where('currency_code', 'EUR')->first());
            $this->assertEquals(110, CurrencyPricing::catalogue($this->product->id, $this->sibling->id, 'EUR')['regular_price']);
        } finally {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($process->isRunning()) $process->stop(1);
        }
    }
}
