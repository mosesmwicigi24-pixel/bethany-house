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
 * Experimental internal-only two-person enrollment. No routes, UI, helper or
 * login trust uses this. Full middleware, real helper UX and security review
 * remain required. The manager must independently verify the key fingerprint.
 */
final class EnrollmentFoundation
{
    private function reject(): never { throw new RuntimeException('Device enrollment failed.'); }

    private function enabled(): void
    {
        if (config('managed_device.enabled') !== true) $this->reject();
    }

    /** All enrollment transactions take user locks in the same numeric order. */
    private function lockActors(int $firstId, int $secondId): void
    {
        if ($firstId === $secondId) $this->reject();
        $ids = [$firstId, $secondId];
        sort($ids, SORT_NUMERIC);
        $users = DB::table('users')->whereIn('id', $ids)->orderBy('id')->lockForUpdate()->get();
        if ($users->count() !== 2) $this->reject();
    }

    /** Snapshot only to find lock targets. Revalidate under lock before use. */
    private function approvalSnapshot(string $approvalId, int $targetId): object
    {
        $snapshot = DB::table('managed_device_enrollment_approvals')->where('id', $approvalId)
            ->where('target_user_id', $targetId)->first();
        if (!$snapshot || $snapshot->approver_token_id === null) $this->reject();
        return $snapshot;
    }

    /** Lock a real stored session; step-up on an in-memory token is not enough. */
    private function session(int $userId, int $tokenId): array
    {
        $user = User::query()->whereKey($userId)->lockForUpdate()->first();
        $token = PersonalAccessToken::query()->whereKey($tokenId)->where('tokenable_id', $userId)
            ->where('tokenable_type', (new User())->getMorphClass())->lockForUpdate()->first();
        if (!$user || $user->status !== 'active' || !$user->canAccessAdmin() || !$token
            || $token->locked_at !== null || ($token->expires_at !== null && now()->gte($token->expires_at))
            || !in_array('*', (array) $token->abilities, true) || PersonalAccessToken::isKioskOnly($token)
            || $token->stepped_up_at === null || $token->stepped_up_at->gt(now())
            || !app(StepUp::class)->isFresh($user, $token)) $this->reject();
        return [$user, $token];
    }

    private function callerToken(User $caller): int
    {
        $token = $caller->currentAccessToken();
        if (!$token instanceof PersonalAccessToken || !$token->exists) $this->reject();
        return (int) $token->id;
    }

    /** Lock both role definition and direct assignment so concurrent removal waits. */
    private function managerRole(User $user): void
    {
        $tables = config('permission.table_names');
        $role = DB::table($tables['roles'])->where('name', 'super_admin')->where('guard_name', 'sanctum')->lockForUpdate()->first();
        if (!$role) $this->reject();
        $key = config('permission.column_names.model_morph_key', 'model_id');
        $assignment = DB::table($tables['model_has_roles'])->where('role_id', $role->id)
            ->where('model_type', $user->getMorphClass())->where($key, $user->id)->lockForUpdate()->first();
        if (!$assignment) $this->reject();
    }

    /** Parse and normalize an actual P-256 SPKI key; fingerprint its DER. */
    private function key(string $pem): array
    {
        if (strlen($pem) > 4096) $this->reject();
        $public = openssl_pkey_get_public($pem);
        $details = $public ? openssl_pkey_get_details($public) : false;
        if (!$public || !$details || $details['type'] !== OPENSSL_KEYTYPE_EC || ($details['ec']['curve_name'] ?? '') !== 'prime256v1') $this->reject();
        $normalized = $details['key'];
        $body = preg_replace('/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/', '', $normalized);
        $der = is_string($body) ? base64_decode($body, true) : false;
        if ($der === false || $der === '') $this->reject();
        return [$normalized, hash('sha256', $der), $public];
    }

    /** Distinct enrollment purpose: the research BHDP sign-in helper cannot yet decode this. */
    private function bytes(array $fields): string
    {
        $out = 'BHEN' . chr(1);
        foreach (['issuerKeyId', 'id', 'machineId', 'fingerprint', 'manager', 'managerSession', 'account', 'session'] as $key) {
            $value = $fields[$key] ?? null;
            if (!is_string($value) || !preg_match('/\A[A-Za-z0-9._:-]{1,128}\z/D', $value)) $this->reject();
            $out .= pack('n', strlen($value)) . $value;
        }
        try { $nonce = ChallengeEncoding::decodeBase64Url($fields['nonce'] ?? null, 32); }
        catch (Throwable) { $this->reject(); }
        $issued = $fields['issuedAt'] ?? null;
        $expires = $fields['expiresAt'] ?? null;
        if (!is_int($issued) || !is_int($expires) || $issued < 0 || $expires <= $issued
            || $expires - $issued > 300000 || $expires > 9007199254740991) $this->reject();
        return $out . $nonce . pack('N2', intdiv($issued, 4294967296), $issued % 4294967296)
            . pack('N2', intdiv($expires, 4294967296), $expires % 4294967296);
    }

    private function approvalFields(object $row): array
    {
        return [
            'issuerKeyId' => $row->issuer_key_id, 'id' => $row->id, 'machineId' => $row->machine_id,
            'fingerprint' => $row->key_fingerprint, 'manager' => (string) $row->approver_id,
            'managerSession' => (string) $row->approver_token_id, 'account' => (string) $row->target_user_id,
            'session' => (string) $row->confirmation_token_id, 'nonce' => $row->nonce,
            'issuedAt' => CarbonImmutable::parse($row->issued_at)->getTimestamp() * 1000,
            'expiresAt' => CarbonImmutable::parse($row->expires_at)->getTimestamp() * 1000,
        ];
    }

    /**
     * The manager approves exactly this key fingerprint for this account.
     * existingMachineId is optional; new IDs are always generated server-side.
     * This is not exposed until fingerprint verification and policies exist.
     */
    public function approve(User $manager, int $targetUserId, string $pem, ?string $existingMachineId = null): array
    {
        $this->enabled();
        if ($manager->id === $targetUserId || ($existingMachineId !== null && !Str::isUuid($existingMachineId))) $this->reject();
        [$normalized, $fingerprint] = $this->key($pem);
        $secret = base64_decode((string) config('managed_device.issuer_secret_base64'), true);
        $issuer = config('managed_device.issuer_key_id');
        if (!function_exists('sodium_crypto_sign_detached') || $secret === false || strlen($secret) !== SODIUM_CRYPTO_SIGN_SECRETKEYBYTES
            || !is_string($issuer) || !preg_match('/\A[A-Za-z0-9._:-]{1,64}\z/D', $issuer)) $this->reject();
        $tokenId = $this->callerToken($manager);
        return DB::transaction(function () use ($manager, $targetUserId, $normalized, $fingerprint, $existingMachineId, $tokenId, $secret, $issuer) {
            $this->lockActors((int) $manager->id, $targetUserId);
            [$lockedManager] = $this->session($manager->id, $tokenId);
            $this->managerRole($lockedManager);
            $target = User::query()->whereKey($targetUserId)->lockForUpdate()->first();
            if (!$target || $target->status !== 'active' || !$target->canAccessAdmin()) $this->reject();
            $machineId = $existingMachineId ?? (string) Str::uuid();
            if ($existingMachineId !== null) {
                $machine = DB::table('managed_machines')->where('id', $machineId)->lockForUpdate()->first();
                if (!$machine || $machine->revoked_at !== null) $this->reject();
                [, $actual] = $this->key($machine->public_key_pem);
                if (!hash_equals($fingerprint, $actual) || !hash_equals($machine->key_fingerprint, $actual)) $this->reject();
                if (DB::table('managed_machine_accounts')->where('machine_id', $machineId)->where('user_id', $targetUserId)->whereNull('revoked_at')->exists()) $this->reject();
            } elseif (DB::table('managed_machines')->where('key_fingerprint', $fingerprint)->exists()) {
                $this->reject();
            }
            $issued = now()->getTimestamp();
            $timestamp = CarbonImmutable::createFromTimestampUTC($issued)->format('Y-m-d H:i:s.uP');
            $fields = ['issuerKeyId' => $issuer, 'id' => (string) Str::uuid(), 'machineId' => $machineId,
                'fingerprint' => $fingerprint, 'manager' => (string) $manager->id, 'account' => (string) $targetUserId,
                'nonce' => ChallengeEncoding::base64Url(random_bytes(32)), 'issuedAt' => $issued * 1000, 'expiresAt' => ($issued + 300) * 1000];
            DB::table('managed_device_enrollment_approvals')->insert(['id' => $fields['id'], 'machine_id' => $machineId,
                'existing_machine' => $existingMachineId !== null, 'public_key_pem' => $normalized, 'key_fingerprint' => $fingerprint,
                'approver_id' => $manager->id, 'approver_token_id' => $tokenId, 'target_user_id' => $targetUserId,
                'nonce' => $fields['nonce'], 'issuer_key_id' => $issuer, 'issued_at' => $timestamp,
                'expires_at' => CarbonImmutable::createFromTimestampUTC($issued + 300)->format('Y-m-d H:i:s.uP'),
                'created_at' => $timestamp, 'updated_at' => $timestamp]);
            return ['approval_id' => $fields['id'], 'machine_id' => $machineId, 'fingerprint' => $fingerprint];
        });
    }

    /** Issue a fresh helper challenge tied to the target's current session. */
    public function begin(User $target, string $approvalId): array
    {
        $this->enabled();
        if (!Str::isUuid($approvalId)) $this->reject();
        $secret = base64_decode((string) config('managed_device.issuer_secret_base64'), true);
        if (!function_exists('sodium_crypto_sign_detached') || $secret === false || strlen($secret) !== SODIUM_CRYPTO_SIGN_SECRETKEYBYTES) $this->reject();
        $tokenId = $this->callerToken($target);
        return DB::transaction(function () use ($target, $approvalId, $tokenId, $secret) {
            $snapshot = $this->approvalSnapshot($approvalId, (int) $target->id);
            $this->lockActors((int) $target->id, (int) $snapshot->approver_id);
            $this->session($target->id, $tokenId);
            [$manager] = $this->session((int) $snapshot->approver_id, (int) $snapshot->approver_token_id);
            $this->managerRole($manager);
            $row = DB::table('managed_device_enrollment_approvals')->where('id', $approvalId)
                ->where('target_user_id', $target->id)->lockForUpdate()->first();
            if (!$row || $row->consumed_at !== null || $row->cancelled_at !== null || now()->gte($row->expires_at)
                || (int) $row->approver_id !== (int) $snapshot->approver_id
                || (int) $row->approver_token_id !== (int) $snapshot->approver_token_id
                || (int) $row->approver_id === (int) $target->id || $row->issuer_key_id !== config('managed_device.issuer_key_id')) $this->reject();
            $nonce = ChallengeEncoding::base64Url(random_bytes(32));
            $timestamp = now()->utc()->format('Y-m-d H:i:s.uP');
            DB::table('managed_device_enrollment_approvals')->where('id', $approvalId)->update([
                'nonce' => $nonce, 'confirmation_token_id' => $tokenId, 'updated_at' => $timestamp,
            ]);
            $row->nonce = $nonce;
            $row->confirmation_token_id = $tokenId;
            $fields = $this->approvalFields($row);
            return ['challenge' => $fields, 'serverSignature' => ChallengeEncoding::base64Url(sodium_crypto_sign_detached($this->bytes($fields), $secret))];
        });
    }

    /** Target confirms on a separate freshly stepped-up session and proves possession. */
    public function confirm(User $target, string $approvalId, string $proof): array
    {
        $this->enabled();
        if (!Str::isUuid($approvalId)) $this->reject();
        $tokenId = $this->callerToken($target);
        return DB::transaction(function () use ($target, $approvalId, $proof, $tokenId) {
            $snapshot = $this->approvalSnapshot($approvalId, (int) $target->id);
            $this->lockActors((int) $target->id, (int) $snapshot->approver_id);
            $this->session($target->id, $tokenId);
            [$manager] = $this->session((int) $snapshot->approver_id, (int) $snapshot->approver_token_id);
            $this->managerRole($manager);
            $row = DB::table('managed_device_enrollment_approvals')->where('id', $approvalId)
                ->where('target_user_id', $target->id)->lockForUpdate()->first();
            if (!$row || $row->consumed_at !== null || $row->cancelled_at !== null || now()->gte($row->expires_at)
                || (int) $row->confirmation_token_id !== $tokenId || (int) $row->approver_id === (int) $target->id
                || (int) $row->approver_id !== (int) $snapshot->approver_id
                || (int) $row->approver_token_id !== (int) $snapshot->approver_token_id
                || $row->issuer_key_id !== config('managed_device.issuer_key_id')) $this->reject();
            [$normalized, $fingerprint, $public] = $this->key($row->public_key_pem);
            if (!hash_equals($row->key_fingerprint, $fingerprint)) $this->reject();
            try {
                $signature = ChallengeEncoding::decodeBase64Url($proof);
                if (openssl_verify($this->bytes($this->approvalFields($row)), $signature, $public, OPENSSL_ALGO_SHA256) !== 1) $this->reject();
            } catch (Throwable) { $this->reject(); }
            $timestamp = now()->utc()->format('Y-m-d H:i:s.uP');
            if (in_array($row->existing_machine, [true, 1, '1', 't', 'true'], true)) {
                $machine = DB::table('managed_machines')->where('id', $row->machine_id)->lockForUpdate()->first();
                if (!$machine || $machine->revoked_at !== null) $this->reject();
                [, $actual] = $this->key($machine->public_key_pem);
                if (!hash_equals($fingerprint, $actual) || !hash_equals($machine->key_fingerprint, $actual)) $this->reject();
                // A second independently approved proposal may have completed
                // since approval was created. Serialize on the machine row
                // and check again before inserting; the partial unique index
                // is the final database guard for all writers.
                if (DB::table('managed_machine_accounts')->where('machine_id', $row->machine_id)
                    ->where('user_id', $target->id)->whereNull('revoked_at')->exists()) $this->reject();
            } else {
                DB::table('managed_machines')->insert(['id' => $row->machine_id, 'public_key_pem' => $normalized,
                    'key_fingerprint' => $fingerprint, 'created_at' => $timestamp, 'updated_at' => $timestamp]);
            }
            $association = (string) Str::uuid();
            DB::table('managed_machine_accounts')->insert(['id' => $association, 'machine_id' => $row->machine_id,
                'user_id' => $target->id, 'created_at' => $timestamp, 'updated_at' => $timestamp]);
            $changed = DB::table('managed_device_enrollment_approvals')->where('id', $approvalId)->whereNull('consumed_at')
                ->update(['consumed_at' => $timestamp, 'confirmation_token_id' => $tokenId, 'updated_at' => $timestamp]);
            if ($changed !== 1) $this->reject();
            return ['machine_id' => $row->machine_id, 'association_id' => $association];
        });
    }
}
