<?php

namespace App\Services\Auth\ManagedDevice;

use InvalidArgumentException;

/** The research BHDP v1 binary format. Not a JSON canonicalization scheme. */
final class ChallengeEncoding
{
    public static function encode(array $challenge): string
    {
        $keys = ['v', 'purpose', 'issuerKeyId', 'id', 'nonce', 'audience', 'account', 'session', 'device', 'association', 'browser', 'issuedAt', 'expiresAt'];
        $actual = array_keys($challenge);
        sort($actual);
        $expected = $keys;
        sort($expected);
        if ($actual !== $expected || $challenge['v'] !== 1 || $challenge['purpose'] !== 'bethany.managed-device-proof.v1'
            || $challenge['audience'] !== 'https://hub.bethanyhouse.co.ke' || !in_array($challenge['browser'], ['Chrome', 'Safari'], true)) {
            throw new InvalidArgumentException('Invalid managed-device challenge');
        }

        $out = 'BHDP' . chr(1);
        foreach (['purpose', 'issuerKeyId', 'id', 'audience', 'account', 'session', 'device', 'association', 'browser'] as $field) {
            $value = $challenge[$field];
            $max = in_array($field, ['issuerKeyId', 'id'], true) ? 64 : 128;
            $isAudience = $field === 'audience';
            if (!is_string($value) || strlen($value) < 1 || strlen($value) > $max
                || (!$isAudience && !preg_match('/\A[A-Za-z0-9._:-]+\z/D', $value))) {
                throw new InvalidArgumentException('Invalid managed-device challenge');
            }
            $out .= pack('n', strlen($value)) . $value;
        }
        $nonce = self::decodeBase64Url($challenge['nonce'] ?? null, 32);
        $issued = $challenge['issuedAt'];
        $expires = $challenge['expiresAt'];
        if (!is_int($issued) || !is_int($expires) || $issued < 0 || $issued > 9007199254740991
            || $expires > 9007199254740991 || $expires <= $issued || $expires - $issued > 60000) {
            throw new InvalidArgumentException('Invalid managed-device challenge');
        }
        return $out . $nonce . pack('N2', intdiv($issued, 4294967296), $issued % 4294967296)
            . pack('N2', intdiv($expires, 4294967296), $expires % 4294967296);
    }

    public static function decodeBase64Url(mixed $value, ?int $exactBytes = null): string
    {
        if (!is_string($value) || strlen($value) === 0 || strlen($value) > 2048 || !preg_match('/\A[A-Za-z0-9_-]+\z/D', $value)) {
            throw new InvalidArgumentException('Invalid managed-device proof');
        }
        $bytes = base64_decode(strtr($value, '-_', '+/') . str_repeat('=', (4 - strlen($value) % 4) % 4), true);
        if ($bytes === false || self::base64Url($bytes) !== $value || ($exactBytes !== null && strlen($bytes) !== $exactBytes)) {
            throw new InvalidArgumentException('Invalid managed-device proof');
        }
        return $bytes;
    }

    public static function base64Url(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }
}
