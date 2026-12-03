<?php

namespace Tests\Feature\Auth;

use App\Services\Auth\ManagedDevice\ChallengeEncoding;
use App\Services\Auth\ManagedDevice\ProofFoundation;
use App\Services\Auth\StepUp;
use Carbon\Carbon;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use RuntimeException;
use Tests\Concerns\SignsInForReal;
use Tests\TestCase;

/** Database-backed tests only; this does not test managed enrollment or browsers. */
class ManagedDeviceProofFoundationTest extends TestCase
{
    use RefreshDatabase, SignsInForReal;

    private function fixture(): array
    {
        $issuer = sodium_crypto_sign_keypair();
        config(['managed_device.enabled' => true, 'managed_device.issuer_key_id' => 'test-issuer',
            'managed_device.issuer_secret_base64' => base64_encode(sodium_crypto_sign_secretkey($issuer))]);
        $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        $this->assertNotFalse($key);
        $public = openssl_pkey_get_details($key)['key'];
        $user = $this->staffWithRoles(['admin']);
        $user->withAccessToken($user->createAuthToken('auth_token')->accessToken);
        $machine = (string) Str::uuid();
        $association = (string) Str::uuid();
        DB::table('managed_machines')->insert(['id' => $machine, 'public_key_pem' => $public,
            'key_fingerprint' => hash('sha256', $public), 'created_at' => now(), 'updated_at' => now()]);
        DB::table('managed_machine_accounts')->insert(['id' => $association, 'machine_id' => $machine,
            'user_id' => $user->id, 'created_at' => now(), 'updated_at' => now()]);
        return [$user, $machine, $association, $key, $issuer];
    }

    private function proof(array $challenge, $privateKey): string
    {
        $this->assertTrue(openssl_sign(ChallengeEncoding::encode($challenge), $signature, $privateKey, OPENSSL_ALGO_SHA256));
        return ChallengeEncoding::base64Url($signature);
    }

    public function test_challenge_encoding_matches_the_independent_node_python_vector(): void
    {
        $vector = json_decode(file_get_contents(base_path('../research/managed-device/test_vectors.json')), true, flags: JSON_THROW_ON_ERROR);
        $this->assertSame($vector['canonical_hex'], bin2hex(ChallengeEncoding::encode($vector['challenge'])));
    }

    public function test_feature_is_disabled_and_does_not_issue_or_consume_by_default(): void
    {
        [$user, $machine, $association] = $this->fixture();
        config(['managed_device.enabled' => false]);
        try { app(ProofFoundation::class)->issue($user, $machine, $association, 'Chrome'); $this->fail('expected refusal'); }
        catch (RuntimeException $e) { $this->assertSame('Device verification failed.', $e->getMessage()); }
        $this->assertDatabaseCount('managed_device_challenges', 0);
    }

    public function test_valid_proof_is_session_bound_signed_and_single_use(): void
    {
        [$user, $machine, $association, $private, $issuer] = $this->fixture();
        $service = app(ProofFoundation::class);
        $result = $service->issue($user, $machine, $association, 'Safari');
        $bytes = ChallengeEncoding::encode($result['challenge']);
        $this->assertTrue(sodium_crypto_sign_verify_detached(ChallengeEncoding::decodeBase64Url($result['serverSignature'], 64), $bytes, sodium_crypto_sign_publickey($issuer)));
        $proof = $this->proof($result['challenge'], $private);
        $this->assertTrue($service->consume($user, $machine, $association, $result['challenge']['id'], $proof));
        try { $service->consume($user, $machine, $association, $result['challenge']['id'], $proof); $this->fail('replay accepted'); }
        catch (RuntimeException $e) { $this->assertSame('Device verification failed.', $e->getMessage()); }
        $this->assertNotNull(DB::table('managed_device_challenges')->where('id', $result['challenge']['id'])->value('consumed_at'));
    }

    public function test_wrong_session_and_wrong_account_fail_closed(): void
    {
        [$user, $machine, $association, $private] = $this->fixture();
        $service = app(ProofFoundation::class);
        $result = $service->issue($user, $machine, $association, 'Chrome');
        $id = $result['challenge']['id'];
        $proof = $this->proof($result['challenge'], $private);
        $originalToken = $user->currentAccessToken();
        $user->withAccessToken($user->createAuthToken('other_session')->accessToken);
        try { $service->consume($user, $machine, $association, $id, $proof); $this->fail('cross-session proof accepted'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_device_challenges')->where('id', $id)->value('consumed_at')); }
        $user->withAccessToken($originalToken);
        $second = $this->staffWithRoles(['admin']);
        $second->withAccessToken($second->createAuthToken('auth_token')->accessToken);
        try { $service->consume($second, $machine, $association, $id, $proof); $this->fail('cross-account proof accepted'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_device_challenges')->where('id', $id)->value('consumed_at')); }
    }

    public function test_invalid_signature_fails_closed(): void
    {
        [$user, $machine, $association] = $this->fixture();
        $service = app(ProofFoundation::class);
        $id = $service->issue($user, $machine, $association, 'Chrome')['challenge']['id'];
        try { $service->consume($user, $machine, $association, $id, ChallengeEncoding::base64Url(random_bytes(64))); $this->fail('invalid signature accepted'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_device_challenges')->where('id', $id)->value('consumed_at')); }
    }

    public function test_revoked_association_fails_closed(): void
    {
        [$user, $machine, $association, $private] = $this->fixture();
        $service = app(ProofFoundation::class);
        $result = $service->issue($user, $machine, $association, 'Chrome');
        $id = $result['challenge']['id'];
        $proof = $this->proof($result['challenge'], $private);
        DB::table('managed_machine_accounts')->where('id', $association)->update(['revoked_at' => now()]);
        try { $service->consume($user, $machine, $association, $id, $proof); $this->fail('revoked association accepted'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_device_challenges')->where('id', $id)->value('consumed_at')); }
    }

    public function test_expired_stored_challenge_fails_closed(): void
    {
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL timestamp check');
        [$user, $machine, $association, $private] = $this->fixture();
        $service = app(ProofFoundation::class);
        $result = $service->issue($user, $machine, $association, 'Chrome');
        $id = $result['challenge']['id'];
        $proof = $this->proof($result['challenge'], $private);
        DB::table('managed_device_challenges')->where('id', $id)->update(['expires_at' => DB::raw("CURRENT_TIMESTAMP - INTERVAL '1 second'")]);
        $this->expectException(RuntimeException::class);
        $service->consume($user, $machine, $association, $id, $proof);
    }

    public function test_nairobi_app_and_utc_postgres_preserve_signed_ttl_and_expiry_boundary(): void
    {
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL timestamp check');
        $previousTimezone = date_default_timezone_get();
        $previousConfigTimezone = config('app.timezone');
        try {
            config(['app.timezone' => 'Africa/Nairobi']);
            date_default_timezone_set('Africa/Nairobi');
            DB::statement("SET LOCAL TIME ZONE 'UTC'");
            Carbon::setTestNow(Carbon::parse('2026-11-30 10:00:00', 'Africa/Nairobi'));
            [$user, $machine, $association, $private] = $this->fixture();
            $service = app(ProofFoundation::class);
            $first = $service->issue($user, $machine, $association, 'Chrome');
            $stored = DB::table('managed_device_challenges')->where('id', $first['challenge']['id'])->first();
            $storedExpiry = $stored->expires_at;
            $this->assertSame(intdiv($first['challenge']['expiresAt'], 1000), Carbon::parse($storedExpiry)->getTimestamp());
            $this->assertSame(60, Carbon::parse($storedExpiry)->getTimestamp() - Carbon::now()->getTimestamp());
            $this->assertSame(Carbon::now()->getTimestamp(), Carbon::parse($stored->created_at)->getTimestamp());
            Carbon::setTestNow(Carbon::parse('2026-11-30 10:00:59', 'Africa/Nairobi'));
            $this->assertTrue($service->consume($user, $machine, $association, $first['challenge']['id'], $this->proof($first['challenge'], $private)));
            $consumed = DB::table('managed_device_challenges')->where('id', $first['challenge']['id'])->first();
            $this->assertSame(Carbon::now()->getTimestamp(), Carbon::parse($consumed->consumed_at)->getTimestamp());
            $this->assertSame(Carbon::now()->getTimestamp(), Carbon::parse($consumed->updated_at)->getTimestamp());
            $second = $service->issue($user, $machine, $association, 'Safari');
            Carbon::setTestNow(Carbon::parse('2026-11-30 10:01:59', 'Africa/Nairobi'));
            try { $service->consume($user, $machine, $association, $second['challenge']['id'], $this->proof($second['challenge'], $private)); $this->fail('expired proof accepted'); }
            catch (RuntimeException) { $this->assertNull(DB::table('managed_device_challenges')->where('id', $second['challenge']['id'])->value('consumed_at')); }
            $admin = $this->staffWithRoles(['super_admin']);
            $admin->withAccessToken($admin->createAuthToken('auth_token')->accessToken);
            app(StepUp::class)->confirmFor($admin, $admin->currentAccessToken());
            $service->revokeMachine($admin, $machine);
            $revoked = DB::table('managed_machines')->where('id', $machine)->first();
            $this->assertSame(Carbon::now()->getTimestamp(), Carbon::parse($revoked->revoked_at)->getTimestamp());
            $this->assertSame(Carbon::now()->getTimestamp(), Carbon::parse($revoked->updated_at)->getTimestamp());
        } finally {
            Carbon::setTestNow();
            date_default_timezone_set($previousTimezone);
            config(['app.timezone' => $previousConfigTimezone]);
        }
    }

    public function test_revocation_requires_current_super_admin_and_fresh_step_up(): void
    {
        [$user, $machine] = $this->fixture();
        try { app(ProofFoundation::class)->revokeMachine($user, $machine); $this->fail('non-admin revoked machine'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_machines')->where('id', $machine)->value('revoked_at')); }
        $admin = $this->staffWithRoles(['super_admin']);
        $admin->withAccessToken($admin->createAuthToken('auth_token')->accessToken);
        try { app(ProofFoundation::class)->revokeMachine($admin, $machine); $this->fail('stale step-up accepted'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_machines')->where('id', $machine)->value('revoked_at')); }
        app(StepUp::class)->confirmFor($admin, $admin->currentAccessToken());
        app(ProofFoundation::class)->revokeMachine($admin, $machine);
        $this->assertNotNull(DB::table('managed_machines')->where('id', $machine)->value('revoked_at'));
    }

    public function test_revocation_denies_a_manager_whose_role_was_removed(): void
    {
        [$user, $machine] = $this->fixture();
        $admin = $this->staffWithRoles(['super_admin']);
        $admin->withAccessToken($admin->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($admin, $admin->currentAccessToken());
        $admin->removeRole('super_admin');
        try {
            app(ProofFoundation::class)->revokeMachine($admin, $machine);
            $this->fail('removed super-admin role still authorized revocation');
        } catch (RuntimeException) {
            $this->assertNull(DB::table('managed_machines')->where('id', $machine)->value('revoked_at'));
        }
    }

    public function test_demoted_user_cannot_issue_or_consume_a_managed_proof(): void
    {
        [$user, $machine, $association, $private] = $this->fixture();
        $service = app(ProofFoundation::class);
        $challenge = $service->issue($user, $machine, $association, 'Chrome')['challenge'];
        $proof = $this->proof($challenge, $private);
        // Keep the previously loaded user and bearer: authorization must use
        // the locked current database record, not a stale model or token.
        DB::table('users')->where('id', $user->id)->update(['user_type' => 'customer']);
        try { $service->issue($user, $machine, $association, 'Safari'); $this->fail('demoted user issued challenge'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_device_challenges', 1); }
        try { $service->consume($user, $machine, $association, $challenge['id'], $proof); $this->fail('demoted user consumed proof'); }
        catch (RuntimeException) { $this->assertNull(DB::table('managed_device_challenges')->where('id', $challenge['id'])->value('consumed_at')); }
    }

    public function test_demoted_super_admin_cannot_revoke_even_if_role_and_token_remain(): void
    {
        [$user, $machine] = $this->fixture();
        $admin = $this->staffWithRoles(['super_admin']);
        $admin->withAccessToken($admin->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($admin, $admin->currentAccessToken());
        DB::table('users')->where('id', $admin->id)->update(['user_type' => 'customer']);
        try {
            app(ProofFoundation::class)->revokeMachine($admin, $machine);
            $this->fail('demoted super-admin revoked machine');
        } catch (RuntimeException) {
            $this->assertNull(DB::table('managed_machines')->where('id', $machine)->value('revoked_at'));
        }
    }

    public function test_revocation_locks_role_and_assignment_before_the_machine(): void
    {
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL lock assertions');
        [$user, $machine] = $this->fixture();
        $admin = $this->staffWithRoles(['super_admin']);
        $admin->withAccessToken($admin->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($admin, $admin->currentAccessToken());
        $queries = [];
        DB::listen(function ($query) use (&$queries) { $queries[] = strtolower($query->sql); });
        app(ProofFoundation::class)->revokeMachine($admin, $machine);
        $locked = array_values(array_filter($queries, fn ($sql) => str_contains($sql, 'for update')));
        $roleIndex = $assignmentIndex = $machineIndex = null;
        foreach ($locked as $index => $sql) {
            if (str_contains($sql, '"roles"')) $roleIndex = $index;
            if (str_contains($sql, '"model_has_roles"')) $assignmentIndex = $index;
            if (str_contains($sql, '"managed_machines"')) $machineIndex = $index;
        }
        $this->assertNotNull($roleIndex, 'role definition was not row-locked');
        $this->assertNotNull($assignmentIndex, 'role assignment was not row-locked');
        $this->assertNotNull($machineIndex, 'machine was not row-locked');
        $this->assertLessThan($assignmentIndex, $roleIndex);
        $this->assertLessThan($machineIndex, $assignmentIndex);
    }
}
