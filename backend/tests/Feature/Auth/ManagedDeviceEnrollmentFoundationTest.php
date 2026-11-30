<?php

namespace Tests\Feature\Auth;

use App\Services\Auth\ManagedDevice\ChallengeEncoding;
use App\Services\Auth\ManagedDevice\EnrollmentChallengeEncoding;
use App\Services\Auth\ManagedDevice\EnrollmentFoundation;
use App\Services\Auth\StepUp;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use RuntimeException;
use Tests\Concerns\SignsInForReal;
use Tests\TestCase;

/** Provisional database tests; no real helper, middleware or production enrollment. */
class ManagedDeviceEnrollmentFoundationTest extends TestCase
{
    use RefreshDatabase, SignsInForReal;

    private function fixture(): array
    {
        $issuer = sodium_crypto_sign_keypair();
        config(['managed_device.enabled' => true, 'managed_device.issuer_key_id' => 'test-issuer',
            'managed_device.issuer_secret_base64' => base64_encode(sodium_crypto_sign_secretkey($issuer))]);
        $manager = $this->staffWithRoles(['super_admin']);
        $manager->withAccessToken($manager->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($manager, $manager->currentAccessToken());
        $target = $this->staffWithRoles(['admin']);
        $target->withAccessToken($target->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($target, $target->currentAccessToken());
        $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        $this->assertNotFalse($key);
        return [$manager, $target, $key, openssl_pkey_get_details($key)['key'], $issuer];
    }

    /** Independent test-side representation of the documented BHEN format. */
    private function bytes(array $c): string
    {
        $data = 'BHEN' . chr($c['v']);
        foreach (['audience', 'issuerKeyId', 'id', 'machineId', 'fingerprint', 'manager', 'managerSession', 'account', 'session'] as $field) {
            $data .= pack('n', strlen($c[$field])) . $c[$field];
        }
        $data .= ChallengeEncoding::decodeBase64Url($c['nonce'], 32);
        foreach (['issuedAt', 'expiresAt'] as $field) $data .= pack('N2', intdiv($c[$field], 4294967296), $c[$field] % 4294967296);
        return $data;
    }

    private function sign(array $challenge, $key): string
    {
        $this->assertTrue(openssl_sign($this->bytes($challenge), $signature, $key, OPENSSL_ALGO_SHA256));
        return ChallengeEncoding::base64Url($signature);
    }

    public function test_bhen_v2_matches_independent_node_swift_vector_and_signatures(): void
    {
        $fixture = json_decode(file_get_contents(base_path('../research/managed-device/macos-prototype/Tests/ManagedDeviceTests/Resources/bhen-vector.json')), true, flags: JSON_THROW_ON_ERROR);
        $bytes = EnrollmentChallengeEncoding::encode($fixture['challenge']);
        $this->assertSame($fixture['canonicalHex'], bin2hex($bytes));
        $issuer = ChallengeEncoding::decodeBase64Url($fixture['issuerSpki']);
        $this->assertSame('302a300506032b6570032100', bin2hex(substr($issuer, 0, 12)));
        $this->assertTrue(sodium_crypto_sign_verify_detached(ChallengeEncoding::decodeBase64Url($fixture['serverSignature'], 64), $bytes, substr($issuer, 12)));
        $der = ChallengeEncoding::decodeBase64Url($fixture['deviceSpki']);
        $this->assertSame($fixture['challenge']['fingerprint'], hash('sha256', $der));
        $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode($der), 64, "\n") . "-----END PUBLIC KEY-----\n";
        $this->assertSame(1, openssl_verify($bytes, ChallengeEncoding::decodeBase64Url($fixture['proof']), $pem, OPENSSL_ALGO_SHA256));
    }

    public function test_bhen_v1_or_wrong_audience_cannot_be_encoded(): void
    {
        $fixture = json_decode(file_get_contents(base_path('../research/managed-device/macos-prototype/Tests/ManagedDeviceTests/Resources/bhen-vector.json')), true, flags: JSON_THROW_ON_ERROR);
        $challenge = $fixture['challenge'];
        $challenge['v'] = 1;
        try { EnrollmentChallengeEncoding::encode($challenge); $this->fail('legacy challenge accepted'); }
        catch (\InvalidArgumentException) { $this->assertTrue(true); }
        $challenge['v'] = 2;
        $challenge['audience'] = 'https://example.invalid';
        $this->expectException(\InvalidArgumentException::class);
        EnrollmentChallengeEncoding::encode($challenge);
    }

    public function test_distinct_manager_and_target_with_fresh_sessions_enroll_exact_key_once(): void
    {
        [$manager, $target, $key, $pem, $issuer] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $approval = $service->approve($manager, $target->id, $pem);
        $this->assertDatabaseCount('managed_machines', 0);
        $this->assertDatabaseHas('managed_device_enrollment_approvals', ['id' => $approval['approval_id'], 'consumed_at' => null]);
        $begin = $service->begin($target, $approval['approval_id']);
        $this->assertSame($approval['fingerprint'], $begin['challenge']['fingerprint']);
        $this->assertSame((string) $target->currentAccessToken()->id, $begin['challenge']['session']);
        $this->assertTrue(sodium_crypto_sign_verify_detached(ChallengeEncoding::decodeBase64Url($begin['serverSignature'], 64),
            $this->bytes($begin['challenge']), sodium_crypto_sign_publickey($issuer)));
        $signature = $this->sign($begin['challenge'], $key);
        $result = $service->confirm($target, $approval['approval_id'], $signature);
        $this->assertSame($approval['machine_id'], $result['machine_id']);
        $this->assertDatabaseHas('managed_machines', ['id' => $result['machine_id'], 'key_fingerprint' => $approval['fingerprint']]);
        $this->assertDatabaseHas('managed_machine_accounts', ['id' => $result['association_id'], 'machine_id' => $result['machine_id'], 'user_id' => $target->id]);
        $this->expectException(RuntimeException::class);
        $service->confirm($target, $approval['approval_id'], $signature);
    }

    public function test_manager_cannot_self_approve_and_target_needs_fresh_step_up(): void
    {
        [$manager, $target, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        try { $service->approve($manager, $manager->id, $pem); $this->fail('self-approval accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_device_enrollment_approvals', 0); }
        $approval = $service->approve($manager, $target->id, $pem);
        $target->currentAccessToken()->forceFill(['stepped_up_at' => null])->save();
        $this->expectException(RuntimeException::class);
        $service->begin($target, $approval['approval_id']);
    }

    public function test_manager_role_removed_or_session_revoked_invalidates_pending_approval(): void
    {
        [$manager, $target, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $approval = $service->approve($manager, $target->id, $pem);
        $manager->removeRole('super_admin');
        try { $service->begin($target, $approval['approval_id']); $this->fail('removed manager role accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_machines', 0); }
        $manager->currentAccessToken()->delete();
        $this->assertDatabaseHas('managed_device_enrollment_approvals', ['id' => $approval['approval_id'], 'approver_token_id' => null]);
        $this->expectException(RuntimeException::class);
        $service->begin($target, $approval['approval_id']);
    }

    public function test_wrong_key_wrong_user_and_changed_session_fail_closed(): void
    {
        [$manager, $target, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $approval = $service->approve($manager, $target->id, $pem);
        $begin = $service->begin($target, $approval['approval_id']);
        $otherKey = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        try { $service->confirm($target, $approval['approval_id'], $this->sign($begin['challenge'], $otherKey)); $this->fail('wrong key accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_machines', 0); }
        $other = $this->staffWithRoles(['admin']);
        $other->withAccessToken($other->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($other, $other->currentAccessToken());
        try { $service->confirm($other, $approval['approval_id'], $this->sign($begin['challenge'], $key)); $this->fail('wrong account accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_machines', 0); }
        $target->withAccessToken($target->createAuthToken('other_session')->accessToken);
        app(StepUp::class)->confirmFor($target, $target->currentAccessToken());
        $this->expectException(RuntimeException::class);
        $service->confirm($target, $approval['approval_id'], $this->sign($begin['challenge'], $key));
    }

    public function test_wrong_version_or_audience_proofs_fail_closed(): void
    {
        [$manager, $target, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $approval = $service->approve($manager, $target->id, $pem);
        $challenge = $service->begin($target, $approval['approval_id'])['challenge'];
        $wrong = $challenge;
        $wrong['v'] = 1;
        try { $service->confirm($target, $approval['approval_id'], $this->sign($wrong, $key)); $this->fail('legacy proof accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_machines', 0); }
        $wrong = $challenge;
        $wrong['audience'] = 'https://example.invalid';
        try { $service->confirm($target, $approval['approval_id'], $this->sign($wrong, $key)); $this->fail('wrong-audience proof accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_machines', 0); }
        config(['managed_device.audience' => 'https://example.invalid']);
        $this->expectException(RuntimeException::class);
        $service->begin($target, $approval['approval_id']);
    }

    public function test_new_begin_invalidates_older_challenge_and_expiry_fails_closed(): void
    {
        [$manager, $target, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $approval = $service->approve($manager, $target->id, $pem);
        $first = $service->begin($target, $approval['approval_id']);
        $second = $service->begin($target, $approval['approval_id']);
        $this->assertNotSame($first['challenge']['nonce'], $second['challenge']['nonce']);
        try { $service->confirm($target, $approval['approval_id'], $this->sign($first['challenge'], $key)); $this->fail('stale proof accepted'); }
        catch (RuntimeException) { $this->assertDatabaseCount('managed_machines', 0); }
        if (DB::getDriverName() !== 'pgsql') $this->markTestSkipped('PostgreSQL expiry assertion');
        DB::table('managed_device_enrollment_approvals')->where('id', $approval['approval_id'])
            ->update(['expires_at' => DB::raw("CURRENT_TIMESTAMP - INTERVAL '1 second'")]);
        $this->expectException(RuntimeException::class);
        $service->confirm($target, $approval['approval_id'], $this->sign($second['challenge'], $key));
    }

    public function test_existing_managed_machine_can_be_linked_to_another_account_without_reusing_first_link(): void
    {
        [$manager, $first, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $approval = $service->approve($manager, $first->id, $pem);
        $begin = $service->begin($first, $approval['approval_id']);
        $firstLink = $service->confirm($first, $approval['approval_id'], $this->sign($begin['challenge'], $key));
        $second = $this->staffWithRoles(['admin']);
        $second->withAccessToken($second->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($second, $second->currentAccessToken());
        $approval2 = $service->approve($manager, $second->id, $pem, $firstLink['machine_id']);
        $begin2 = $service->begin($second, $approval2['approval_id']);
        $secondLink = $service->confirm($second, $approval2['approval_id'], $this->sign($begin2['challenge'], $key));
        $this->assertSame($firstLink['machine_id'], $secondLink['machine_id']);
        $this->assertNotSame($firstLink['association_id'], $secondLink['association_id']);
        $this->assertDatabaseCount('managed_machines', 1);
        $this->assertDatabaseCount('managed_machine_accounts', 2);
    }

    public function test_two_prior_approvals_cannot_create_duplicate_active_links(): void
    {
        [$manager, $first, $key, $pem] = $this->fixture();
        $service = app(EnrollmentFoundation::class);
        $initial = $service->approve($manager, $first->id, $pem);
        $initialChallenge = $service->begin($first, $initial['approval_id']);
        $machine = $service->confirm($first, $initial['approval_id'], $this->sign($initialChallenge['challenge'], $key))['machine_id'];
        $target = $this->staffWithRoles(['admin']);
        $target->withAccessToken($target->createAuthToken('auth_token')->accessToken);
        app(StepUp::class)->confirmFor($target, $target->currentAccessToken());
        // Both approvals exist before either creates the second user's link.
        $firstApproval = $service->approve($manager, $target->id, $pem, $machine);
        $secondApproval = $service->approve($manager, $target->id, $pem, $machine);
        $firstChallenge = $service->begin($target, $firstApproval['approval_id']);
        $secondChallenge = $service->begin($target, $secondApproval['approval_id']);
        $service->confirm($target, $firstApproval['approval_id'], $this->sign($firstChallenge['challenge'], $key));
        try {
            $service->confirm($target, $secondApproval['approval_id'], $this->sign($secondChallenge['challenge'], $key));
            $this->fail('duplicate active association accepted');
        } catch (RuntimeException) {
            $this->assertSame(1, DB::table('managed_machine_accounts')->where('machine_id', $machine)
                ->where('user_id', $target->id)->whereNull('revoked_at')->count());
            $this->assertNull(DB::table('managed_device_enrollment_approvals')->where('id', $secondApproval['approval_id'])->value('consumed_at'));
        }
    }
}
