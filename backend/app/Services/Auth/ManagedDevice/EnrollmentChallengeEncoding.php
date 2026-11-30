<?php

namespace App\Services\Auth\ManagedDevice;

use InvalidArgumentException;

/** BHEN v2: distinct enrollment domain, explicitly bound to the Hub audience. */
final class EnrollmentChallengeEncoding
{
    public static function encode(array $fields): string
    {
        $expected = ['v', 'audience', 'issuerKeyId', 'id', 'machineId', 'fingerprint', 'manager', 'managerSession', 'account', 'session', 'nonce', 'issuedAt', 'expiresAt'];
        $actual = array_keys($fields);
        sort($actual);
        sort($expected);
        if ($actual !== $expected || $fields['v'] !== 2 || $fields['audience'] !== 'https://hub.bethanyhouse.co.ke'
            || !is_string($fields['fingerprint']) || !preg_match('/\A[0-9a-f]{64}\z/D', $fields['fingerprint'])) {
            throw new InvalidArgumentException('Invalid managed-device enrollment challenge');
        }
        $out = 'BHEN' . chr(2);
        foreach (['audience', 'issuerKeyId', 'id', 'machineId', 'fingerprint', 'manager', 'managerSession', 'account', 'session'] as $key) {
            $value = $fields[$key];
            if (!is_string($value) || strlen($value) < 1 || strlen($value) > 128
                || ($key !== 'audience' && !preg_match('/\A[A-Za-z0-9._:-]+\z/D', $value))) {
                throw new InvalidArgumentException('Invalid managed-device enrollment challenge');
            }
            $out .= pack('n', strlen($value)) . $value;
        }
        $nonce = ChallengeEncoding::decodeBase64Url($fields['nonce'], 32);
        $issued = $fields['issuedAt'];
        $expires = $fields['expiresAt'];
        if (!is_int($issued) || !is_int($expires) || $issued < 0 || $expires <= $issued
            || $expires - $issued > 300000 || $expires > 9007199254740991) {
            throw new InvalidArgumentException('Invalid managed-device enrollment challenge');
        }
        return $out . $nonce . pack('N2', intdiv($issued, 4294967296), $issued % 4294967296)
            . pack('N2', intdiv($expires, 4294967296), $expires % 4294967296);
    }
}
