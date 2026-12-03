<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Support\MeasurementProfiles;
use Illuminate\Foundation\Testing\RefreshDatabaseState;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Symfony\Component\Process\Process;
use Tests\TestCase;

/** Exercises genuine competing PostgreSQL sessions, rather than simulated locking. */
class MeasurementProfileConcurrencyTest extends TestCase
{
    private bool $ready = false;

    protected function setUp(): void
    {
        parent::setUp();
        $database = (string) DB::connection()->getDatabaseName();
        if (!app()->environment('testing') || !preg_match('/^(test(?:ing)?|test_.+|.+_test(?:ing)?)$/i', $database)) {
            throw new \RuntimeException('Refusing to reset a database that is not explicitly named for tests.');
        }
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('Requires PostgreSQL row locks.');
        Artisan::call('migrate:fresh', ['--force' => true]);
        $this->ready = true;
    }

    protected function tearDown(): void
    {
        try {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($this->ready) Artisan::call('migrate:fresh', ['--force' => true]);
        } finally {
            RefreshDatabaseState::$migrated = false;
            parent::tearDown();
        }
    }

    private function compete(string $workerProfile): array
    {
        $product = Product::factory()->create();
        $tag = 'measurement-test-' . bin2hex(random_bytes(8));
        $config = DB::connection()->getConfig();
        DB::beginTransaction();
        $locked = Product::whereKey($product->id)->lockForUpdate()->firstOrFail();
        $process = new Process([PHP_BINARY, base_path('tests/Support/measurement_profile_concurrency_worker.php'),
            $tag, (string) $product->id, $workerProfile, MeasurementProfiles::version(null)], base_path(), [
            'APP_ENV' => 'testing', 'DB_CONNECTION' => 'pgsql', 'DB_HOST' => $config['host'],
            'DB_PORT' => (string) $config['port'], 'DB_DATABASE' => $config['database'],
            'DB_USERNAME' => $config['username'], 'DB_PASSWORD' => $config['password'],
            'CACHE_STORE' => 'array', 'QUEUE_CONNECTION' => 'sync',
        ], null, 45);
        $process->start();
        try {
            $deadline = microtime(true) + 20;
            $holder = (int) DB::selectOne('SELECT pg_backend_pid() AS pid')->pid;
            $blocked = false;
            do {
                DB::statement('SELECT pg_stat_clear_snapshot()');
                $waiting = DB::selectOne('SELECT wait_event_type, CASE WHEN ? = ANY(pg_blocking_pids(pid)) THEN 1 ELSE 0 END AS blocked FROM pg_stat_activity WHERE application_name = ?', [$holder, $tag]);
                if ($waiting && $waiting->wait_event_type === 'Lock' && (int) $waiting->blocked === 1) {
                    $blocked = true;
                    break;
                }
                if (!$process->isRunning()) $this->fail('Worker exited before row lock: ' . $process->getOutput() . $process->getErrorOutput());
                usleep(50000);
            } while (microtime(true) < $deadline);
            $this->assertTrue($blocked, 'Worker did not wait for the row lock.');
            $men = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
            $locked->measurement_profiles = ['men' => $men, 'ladies' => null];
            $locked->save();
            DB::commit();
            $process->wait();
            $this->assertTrue($process->isSuccessful(), $process->getErrorOutput());
            return [json_decode($process->getOutput(), true, 512, JSON_THROW_ON_ERROR), $product->fresh(), $men];
        } finally {
            if (DB::transactionLevel() > 0) DB::rollBack(0);
            if ($process->isRunning()) $process->stop();
        }
    }

    public function test_concurrent_different_sheets_are_both_retained(): void
    {
        [$result, $product, $men] = $this->compete('ladies');
        $this->assertSame(200, $result['status'] ?? null, json_encode($result));
        $this->assertSame($men, $product->measurement_profiles['men']);
        $this->assertSame('Bust', $product->measurement_profiles['ladies'][0]['name']);
    }

    public function test_concurrent_same_sheet_rejects_the_stale_writer(): void
    {
        [$result, $product, $men] = $this->compete('men');
        $this->assertSame(409, $result['status'] ?? null, json_encode($result));
        $this->assertSame($men, $product->measurement_profiles['men']);
    }
}
