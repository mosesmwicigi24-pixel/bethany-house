<?php

namespace App\Services\Auth\ManagedDevice;

use App\Models\PersonalAccessToken;
use App\Models\User;
use App\Services\Auth\StepUp;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use RuntimeException;
use Throwable;

/**
 * Experimental, unreachable backend proof primitive. No enrollment or login
 * trusts it. Future controllers MUST enforce the full Sanctum guard/session
 * policy, independent manager approval and user consent before integration.
 */
final class ProofFoundation
{
    private function reject(): never { throw new RuntimeException('Device verification failed.'); }

    private function enabled(): void
    {
        if (config('managed_device.enabled') !== true) $this->reject();
    }

    private function session(User $user): PersonalAccessToken
    {
        $current = $user->currentAccessToken();
        if (!$current instanceof PersonalAccessToken || !$current->exists) $this->reject();
        $storedUser = User::query()->whereKey($user->id)->lockForUpdate()->first();
        $token = PersonalAccessToken::query()->where('id', $current->id)
            ->where('tokenable_id', $user->id)->where('tokenable_type', $user->getMorphClass())->lockForUpdate()->first();
        if (!$storedUser || $storedUser->status !== 'active' || !$storedUser->canAccessAdmin() || !$token || $token->locked_at !== null
            || ($token->expires_at !== null && now()->gte($token->expires_at))
            || !in_array('*', (array) $token->abilities, true) || PersonalAccessToken::isKioskOnly($token)) $this->reject();
        return $token;
    }

    private function machine(string $machineId, string $associationId, int $userId): array
    {
        $machine = DB::table('managed_machines')->where('id', $machineId)->lockForUpdate()->first();
        $association = DB::table('managed_machine_accounts')->where('id', $associationId)
            ->where('machine_id', $machineId)->where('user_id', $userId)->lockForUpdate()->first();
        if (!$machine || $machine->revoked_at !== null || !$association || $association->revoked_at !== null) $this->reject();
        return [$machine, $association];
    }

    /** @return array{challenge: array, serverSignature: string} */
    public function issue(User $user, string $machineId, string $associationId, string $browser): array
    {
        $this->enabled();
        if (!Str::isUuid($machineId) || !Str::isUuid($associationId) || !in_array($browser, ['Chrome', 'Safari'], true)) $this->reject();
        $secret = base64_decode((string) config('managed_device.issuer_secret_base64'), true);
        $issuer = config('managed_device.issuer_key_id');
        if (!function_exists('sodium_crypto_sign_detached') || $secret === false || strlen($secret) !== SODIUM_CRYPTO_SIGN_SECRETKEYBYTES
            || !is_string($issuer) || !preg_match('/\A[A-Za-z0-9._:-]{1,64}\z/D', $issuer)) $this->reject();

        return DB::transaction(function () use ($user, $machineId, $associationId, $browser, $secret, $issuer) {
            $token = $this->session($user);
            $this->machine($machineId, $associationId, $user->id);
            $issuedAt = now()->getTimestamp() * 1000;
            $challenge = [
                'v' => 1, 'purpose' => 'bethany.managed-device-proof.v1', 'issuerKeyId' => $issuer,
                'id' => (string) Str::uuid(), 'nonce' => ChallengeEncoding::base64Url(random_bytes(32)),
                'audience' => config('managed_device.audience'), 'account' => (string) $user->id,
                'session' => (string) $token->id, 'device' => $machineId, 'association' => $associationId,
                'browser' => $browser, 'issuedAt' => $issuedAt, 'expiresAt' => $issuedAt + 60000,
            ];
            try {
                $bytes = ChallengeEncoding::encode($challenge);
                $signature = sodium_crypto_sign_detached($bytes, $secret);
            } catch (Throwable) { $this->reject(); }
            // PostgreSQL timestamptz interprets timezone-less bindings using
            // the database session timezone, which may differ from Laravel's.
            // Bind explicit UTC offsets and match the signed expiry exactly.
            $writtenAt = now()->utc()->format('Y-m-d H:i:s.uP');
            $expiresAt = CarbonImmutable::createFromTimestampUTC(intdiv($challenge['expiresAt'], 1000))->format('Y-m-d H:i:s.uP');
            DB::table('managed_device_challenges')->insert([
                'id' => $challenge['id'], 'machine_id' => $machineId, 'association_id' => $associationId,
                'user_id' => $user->id, 'token_id' => $token->id, 'challenge' => json_encode($challenge, JSON_THROW_ON_ERROR),
                'expires_at' => $expiresAt, 'created_at' => $writtenAt, 'updated_at' => $writtenAt,
            ]);
            return ['challenge' => $challenge, 'serverSignature' => ChallengeEncoding::base64Url($signature)];
        });
    }

    /** No caller may use this result for login or to suppress an alert yet. */
    public function consume(User $user, string $machineId, string $associationId, string $challengeId, string $proof): bool
    {
        $this->enabled();
        if (!Str::isUuid($machineId) || !Str::isUuid($associationId) || !Str::isUuid($challengeId)) $this->reject();
        return DB::transaction(function () use ($user, $machineId, $associationId, $challengeId, $proof) {
            $token = $this->session($user);
            [$machine] = $this->machine($machineId, $associationId, $user->id);
            $row = DB::table('managed_device_challenges')->where('id', $challengeId)->where('machine_id', $machineId)
                ->where('association_id', $associationId)->where('user_id', $user->id)->where('token_id', $token->id)->lockForUpdate()->first();
            if (!$row || $row->consumed_at !== null || now()->gte($row->expires_at)) $this->reject();
            try {
                $challenge = json_decode($row->challenge, true, 32, JSON_THROW_ON_ERROR);
                $bytes = ChallengeEncoding::encode($challenge);
                $signature = ChallengeEncoding::decodeBase64Url($proof);
                $key = openssl_pkey_get_public($machine->public_key_pem);
                $details = $key ? openssl_pkey_get_details($key) : false;
                if (!$key || !$details || $details['type'] !== OPENSSL_KEYTYPE_EC
                    || ($details['ec']['curve_name'] ?? '') !== 'prime256v1'
                    || $challenge['id'] !== $row->id || $challenge['device'] !== $machineId
                    || $challenge['association'] !== $associationId || $challenge['account'] !== (string) $user->id
                    || $challenge['session'] !== (string) $token->id || now()->getTimestamp() * 1000 >= $challenge['expiresAt']
                    || openssl_verify($bytes, $signature, $key, OPENSSL_ALGO_SHA256) !== 1) $this->reject();
            } catch (Throwable) { $this->reject(); }
            $consumedAt = now()->utc()->format('Y-m-d H:i:s.uP');
            $changed = DB::table('managed_device_challenges')->where('id', $challengeId)->whereNull('consumed_at')
                ->update(['consumed_at' => $consumedAt, 'updated_at' => $consumedAt]);
            if ($changed !== 1) $this->reject();
            return true;
        });
    }

    /** Internal only; production authorization and audit integration are not complete. */
    public function revokeMachine(User $actor, string $machineId): void
    {
        $this->enabled();
        if (!Str::isUuid($machineId)) $this->reject();
        DB::transaction(function () use ($actor, $machineId) {
            $token = $this->session($actor);
            $freshActor = User::query()->find($actor->id);
            if (!$freshActor || $freshActor->status !== 'active'
                || $token->stepped_up_at === null || $token->stepped_up_at->gt(now())
                || !app(ManagedDeviceRoleLock::class)->isSuperAdmin($freshActor)
                || !app(StepUp::class)->isFresh($freshActor, $token)) $this->reject();
            $machine = DB::table('managed_machines')->where('id', $machineId)->lockForUpdate()->first();
            if (!$machine) $this->reject();
            if ($machine->revoked_at === null) {
                $revokedAt = now()->utc()->format('Y-m-d H:i:s.uP');
                DB::table('managed_machines')->where('id', $machineId)->update(['revoked_at' => $revokedAt, 'updated_at' => $revokedAt]);
            }
        });
    }
}
