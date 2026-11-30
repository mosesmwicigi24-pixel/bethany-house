<?php

namespace Tests\Feature\Auth;

use App\Models\User;
use App\Services\Auth\ManagedDevice\ChallengeEncoding;
use App\Services\Auth\ManagedDevice\PurgeExpiredProofs;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Request;
use Illuminate\Routing\Middleware\ThrottleRequests;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Str;
use Tests\Concerns\SignsInForReal;
use Tests\TestCase;

class ManagedDeviceProofHttpTest extends TestCase
{
    use RefreshDatabase, SignsInForReal;

    private const BASE = '/api/v1/admin/security/managed-device-proofs';

    protected function setUp(): void
    {
        parent::setUp();
        // The durable per-user quota is tested below; check route throttle
        // registration separately so unrelated shared limiters do not mask it.
        $this->withoutMiddleware(ThrottleRequests::class);
        $issuer = sodium_crypto_sign_keypair();
        config(['managed_device.enabled' => true, 'managed_device.http_enabled' => true,
            'managed_device.issuer_key_id' => 'test-issuer',
            'managed_device.issuer_secret_base64' => base64_encode(sodium_crypto_sign_secretkey($issuer))]);
    }

    private function fixture(): array
    {
        $user = $this->staffWithRoles(['admin']);
        $token = $this->bearerFor($user);
        $private = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        $public = openssl_pkey_get_details($private)['key'];
        $machine = (string) Str::uuid();
        $association = (string) Str::uuid();
        DB::table('managed_machines')->insert(['id' => $machine, 'public_key_pem' => $public,
            'key_fingerprint' => hash('sha256', $public), 'created_at' => now(), 'updated_at' => now()]);
        DB::table('managed_machine_accounts')->insert(['id' => $association, 'machine_id' => $machine,
            'user_id' => $user->id, 'created_at' => now(), 'updated_at' => now()]);
        return [$user, $token, $private, $machine, $association];
    }

    private function payload(string $machine): array { return ['machine_id' => $machine, 'browser' => 'Chrome']; }

    private function proof(array $challenge, $private): string
    {
        $this->assertTrue(openssl_sign(ChallengeEncoding::encode($challenge), $signature, $private, OPENSSL_ALGO_SHA256));
        return ChallengeEncoding::base64Url($signature);
    }

    public function test_shipped_configuration_keeps_both_feature_switches_off(): void
    {
        $shipped = require base_path('config/managed_device.php');
        $this->assertFalse($shipped['enabled']);
        $this->assertFalse($shipped['http_enabled']);
    }

    public function test_route_requires_auth_and_both_disabled_by_default_flags(): void
    {
        [$user, $token, $private, $machine] = $this->fixture();
        $this->postJson(self::BASE . '/challenge', $this->payload($machine))->assertUnauthorized();
        config(['managed_device.http_enabled' => false]);
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertNotFound();
        config(['managed_device.http_enabled' => true, 'managed_device.enabled' => false]);
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertNotFound();
        $this->assertDatabaseCount('managed_device_challenges', 0);
    }

    public function test_staff_can_prove_once_but_signature_does_not_trust_session(): void
    {
        [$user, $token, $private, $machine] = $this->fixture();
        $before = DB::table('personal_access_tokens')->where('tokenable_id', $user->id)->first();
        $challenge = $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload(strtoupper($machine)))->assertOk()->json('challenge');
        $this->assertSame($machine, $challenge['device']);
        $data = ['proof' => $this->proof($challenge, $private)];
        $uri = self::BASE . '/' . $challenge['id'] . '/verify';
        $this->withBearer($token, 'POST', $uri, $data)->assertOk()->assertExactJson(['proof_valid' => true, 'session_trusted' => false]);
        $this->withBearer($token, 'POST', $uri, $data)->assertNotFound();
        $after = DB::table('personal_access_tokens')->where('id', $before->id)->first();
        $this->assertSame($before->abilities, $after->abilities);
        $this->assertSame($before->device_id, $after->device_id);
    }

    public function test_cross_account_wrong_session_and_demoted_access_are_refused(): void
    {
        [$user, $token, $private, $machine] = $this->fixture();
        $challenge = $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertOk()->json('challenge');
        $proof = ['proof' => $this->proof($challenge, $private)];
        $uri = self::BASE . '/' . $challenge['id'] . '/verify';
        $other = $this->staffWithRoles(['admin']);
        $otherToken = $this->bearerFor($other);
        $this->withBearer($otherToken, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertNotFound();
        $this->withBearer($otherToken, 'POST', $uri, $proof)->assertNotFound();
        $newSession = $this->bearerFor($user);
        $this->withBearer($newSession, 'POST', $uri, $proof)->assertNotFound();
        DB::table('users')->where('id', $user->id)->update(['user_type' => 'customer']);
        $this->withBearer($token, 'POST', $uri, $proof)->assertForbidden();
        $this->assertNull(DB::table('managed_device_challenges')->where('id', $challenge['id'])->value('consumed_at'));
    }

    public function test_inputs_are_bounded_and_missing_association_or_invalid_proof_is_generic(): void
    {
        [$user, $token, $private, $machine] = $this->fixture();
        $this->withBearer($token, 'POST', self::BASE . '/challenge', ['machine_id' => 'bad', 'browser' => 'Other'])->assertUnprocessable();
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine) + ['extra' => 'ignored'])->assertUnprocessable();
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload((string) Str::uuid()))->assertNotFound();
        $challenge = $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertOk()->json('challenge');
        $uri = self::BASE . '/' . $challenge['id'] . '/verify';
        $this->withBearer($token, 'POST', $uri, ['proof' => str_repeat('x', 145)])->assertUnprocessable();
        $this->withBearer($token, 'POST', $uri, ['proof' => 'a', 'extra' => 'ignored'])->assertUnprocessable();
        $this->withBearer($token, 'POST', $uri, ['proof' => ChallengeEncoding::base64Url(random_bytes(64))])->assertNotFound();
    }

    public function test_durable_quota_and_purge_refuse_excess_but_keep_live_challenges(): void
    {
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL expiry assertion');
        [$user, $token, $private, $machine] = $this->fixture();
        $ids = [];
        for ($i = 0; $i < 5; $i++) {
            $ids[] = $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertOk()->json('challenge.id');
        }
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertStatus(429);
        DB::table('managed_device_challenges')->where('id', $ids[0])->update(['expires_at' => DB::raw("CURRENT_TIMESTAMP - INTERVAL '1 second'")]);
        $this->assertSame(1, app(PurgeExpiredProofs::class)->run());
        $this->assertDatabaseMissing('managed_device_challenges', ['id' => $ids[0]]);
        $this->assertDatabaseHas('managed_device_challenges', ['id' => $ids[1]]);
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertOk();
    }

    public function test_purge_limits_each_batch_and_leaves_live_proofs(): void
    {
        [$user, $token, $private, $machine] = $this->fixture();
        $live = $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertOk()->json('challenge.id');
        $prototype = (array) DB::table('managed_device_challenges')->where('id', $live)->first();
        $expiredAt = now()->subMinute()->utc()->format('Y-m-d H:i:s.uP');
        $expired = [];
        for ($i = 0; $i < 501; $i++) {
            $row = $prototype;
            $row['id'] = (string) Str::uuid();
            $row['expires_at'] = $expiredAt;
            $expired[] = $row;
        }
        DB::table('managed_device_challenges')->insert($expired);
        $purge = app(PurgeExpiredProofs::class);
        $this->assertSame(500, $purge->run());
        $this->assertDatabaseHas('managed_device_challenges', ['id' => $live]);
        $this->assertSame(1, $purge->run());
        $this->assertSame(0, $purge->run());
        $this->assertDatabaseCount('managed_device_challenges', 1);
    }

    public function test_both_routes_register_a_strict_throttle(): void
    {
        foreach ([self::BASE . '/challenge', self::BASE . '/' . Str::uuid() . '/verify'] as $path) {
            $route = Route::getRoutes()->match(Request::create($path, 'POST'));
            $this->assertContains('throttle:10,1', $route->gatherMiddleware());
        }
    }

    public function test_http_throttle_is_enforced_for_authenticated_requests(): void
    {
        $this->withMiddleware(ThrottleRequests::class);
        [$user, $token] = $this->fixture();
        $unknown = $this->payload((string) Str::uuid());
        for ($i = 0; $i < 10; $i++) {
            $this->withBearer($token, 'POST', self::BASE . '/challenge', $unknown)->assertNotFound();
        }
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $unknown)->assertStatus(429);
    }

    public function test_quota_lock_precedes_the_user_challenge_count(): void
    {
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL lock assertions');
        [$user, $token, $private, $machine] = $this->fixture();
        $queries = [];
        DB::listen(function ($query) use (&$queries) { $queries[] = strtolower($query->sql); });
        $this->withBearer($token, 'POST', self::BASE . '/challenge', $this->payload($machine))->assertOk();
        $lockIndex = $countIndex = null;
        foreach ($queries as $index => $sql) {
            if ($lockIndex === null && str_contains($sql, '"users"') && str_contains($sql, 'for update')) $lockIndex = $index;
            if ($countIndex === null && str_contains($sql, '"managed_device_challenges"') && str_contains($sql, 'count(')) $countIndex = $index;
        }
        $this->assertNotNull($lockIndex);
        $this->assertNotNull($countIndex);
        $this->assertLessThan($countIndex, $lockIndex);
    }

    public function test_expired_proof_purge_is_scheduled_each_minute_without_overlap(): void
    {
        Artisan::call('schedule:list');
        $events = app(\Illuminate\Console\Scheduling\Schedule::class)->events();
        $matches = array_values(array_filter($events, fn ($event) => $event->description === 'purge-expired-managed-device-proofs'));
        $this->assertCount(1, $matches);
        $this->assertSame('* * * * *', $matches[0]->expression);
        $this->assertTrue($matches[0]->withoutOverlapping);
    }
}
