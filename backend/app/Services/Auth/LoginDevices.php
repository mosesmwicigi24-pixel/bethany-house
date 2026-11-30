<?php

namespace App\Services\Auth;

use App\Mail\NewSignInDeviceMail;
use App\Models\User;
use App\Services\ActivityLogService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Mail;

/**
 * Suspicious sign-in (role plan §12.4): a correct password from a device the
 * account has not signed in from before.
 *
 * A device is the browser family + operating system ("Chrome on Windows") and
 * the network it comes from (IPv4 /24, IPv6 /48) — no paid lookup. When the
 * edge supplies a country (Cloudflare's CF-IPCountry) it is recorded with the
 * device and named in the flag, but it is not trusted to make a device known.
 *
 * On a new device: the attempt is flagged on the audit trail
 * (suspicious_sign_in) and the person is emailed. A device becomes known only
 * after a COMPLETE sign-in, so a password alone (2FA refused) never teaches the
 * system an attacker's device. There is no "remember this device" bypass of
 * two-step sign-in: when 2FA is on it is asked for on every sign-in.
 *
 * An account with no known device yet (its first sign-in after this shipped)
 * is not flagged: there is nothing to compare with, and every member of staff
 * would otherwise be emailed on the day it went live.
 */
class LoginDevices
{
    /** @return array{fingerprint:string, agent:string, network:?string, country:?string} */
    public function describe(Request $request): array
    {
        $agent   = self::agentFamily((string) $request->userAgent());
        $network = self::network((string) $request->ip());
        $country = strtoupper((string) $request->header('CF-IPCountry'));
        $country = preg_match('/^[A-Z]{2}$/', $country) && $country !== 'XX' && $country !== 'T1' ? $country : null;

        return [
            'fingerprint' => hash('sha256', $agent . '|' . ($network ?? '-')),
            'agent'       => $agent,
            'network'     => $network,
            'country'     => $country,
        ];
    }

    /**
     * Called once the password is proved. Flags + emails on a new device.
     * Returns true when the sign-in is suspicious.
     */
    public function assess(User $user, Request $request): bool
    {
        $d = $this->describe($request);

        $known = DB::table('login_devices')->where('user_id', $user->id);
        if (!(clone $known)->exists()) {
            return false;
        }
        $device = app(Devices::class)->knownTo($user, $request);
        $hasKeyedHistory = DB::table('device_user')->where('user_id', $user->id)->exists();
        $fingerprint = $this->fingerprintFor($d['fingerprint'], $request);
        $seen = (clone $known)->where('fingerprint', $fingerprint)->exists();
        // Prior releases stored the unkeyed network fingerprint, with its
        // device_id where available. Accept it only for that same account/device.
        $legacySeen = (clone $known)->where('fingerprint', $d['fingerprint'])
            ->when($device, fn ($q) => $q->where('device_id', $device->id))
            ->exists();
        if ($seen || ($legacySeen && ($device || !$hasKeyedHistory))) {
            return false;
        }

        // The browser's own device key, if this account has completed a
        // sign-in on it before: the same machine on a network not seen
        // before. Named for the email, still flagged — a key is not proof.
        $known = $device;
        $visibleDevice = $known ? app(Devices::class)->presentById((int) $known->id, $user) : null;

        ActivityLogService::log('suspicious_sign_in', $user, [
            'flag'    => $known ? 'new_network' : 'new_device',
            'device'  => $d['agent'],
            'device_id'   => $known?->id,
            'device_name' => $visibleDevice['name'] ?? null,
            'network' => $d['network'],
            'country' => $d['country'],
            'ip'      => $request->ip(),
        ], "Sign-in from a new device for {$user->email}: {$d['agent']}" . ($d['country'] ? " ({$d['country']})" : ''), $user);

        try {
            if ($user->email) {
                Mail::to($user->email)->queue(new NewSignInDeviceMail(
                    name:    $user->first_name ?: $user->email,
                    device:  $visibleDevice['label'] ?? Devices::facts((string) $request->userAgent(), Devices::touchPoints($request)),
                    ip:      (string) $request->ip(),
                    country: $d['country'],
                    at:      now()->timezone(config('app.timezone'))->format('j M Y, H:i'),
                    account: trim("{$user->first_name} {$user->last_name}") . " ({$user->email})",
                    knownDevice: $known !== null,
                    namedByAdmin: $known?->name_source === 'admin',
                ));
            }
        } catch (\Throwable $e) {
            // The flag is on the trail either way; a mail outage must not block sign-in.
            Log::error('new sign-in device mail failed', ['user_id' => $user->id, 'error' => $e->getMessage()]);
        }

        return true;
    }

    /** Called after a complete sign-in: this device is now known. */
    public function remember(User $user, Request $request): void
    {
        DB::table('device_account_history')->insertOrIgnore(['user_id' => $user->id, 'first_seen_at' => now()]);
        $d = $this->describe($request);
        $fingerprint = $this->fingerprintFor($d['fingerprint'], $request);
        $now = now();

        $updated = DB::table('login_devices')
            ->where('user_id', $user->id)->where('fingerprint', $fingerprint)
            ->update(['last_seen_at' => $now, 'country' => $d['country']]);

        if ($updated === 0) {
            DB::table('login_devices')->insertOrIgnore([
                'user_id'       => $user->id,
                'fingerprint'   => $fingerprint,
                'agent_family'  => mb_substr($d['agent'], 0, 64),
                'network'       => $d['network'],
                'country'       => $d['country'],
                'first_seen_at' => $now,
                'last_seen_at'  => $now,
            ]);
        }

        // The named device (when the console sent its key), linked so that
        // removing the device makes its next sign-in raise the alarm again.
        if ($deviceId = app(Devices::class)->register($user, $request)) {
            DB::table('login_devices')->where('user_id', $user->id)->where('fingerprint', $fingerprint)
                ->update(['device_id' => $deviceId]);
        }
    }

    private function fingerprintFor(string $networkFingerprint, Request $request): string
    {
        $keyHash = Devices::keyHash($request);
        return $keyHash ? hash('sha256', $networkFingerprint . '|' . $keyHash) : $networkFingerprint;
    }

    public static function agentFamily(string $ua): string
    {
        if (preg_match('/BethanyHub\/[^\s]+\s*\((ios|ipados|macos|android);/i', $ua, $match)) {
            $platform = match (strtolower($match[1])) {
                'ios' => 'iOS', 'ipados' => 'iPadOS', 'macos' => 'macOS', 'android' => 'Android',
            };
            return "Bethany Hub app on {$platform}";
        }
        $os = match (true) {
            str_contains($ua, 'iPhone') || str_contains($ua, 'iPad')        => 'iOS',
            str_contains($ua, 'Android')                                    => 'Android',
            str_contains($ua, 'Windows')                                    => 'Windows',
            str_contains($ua, 'Mac OS X') || str_contains($ua, 'Macintosh') => 'macOS',
            str_contains($ua, 'CrOS')                                       => 'ChromeOS',
            str_contains($ua, 'Linux')                                      => 'Linux',
            default                                                         => 'unknown system',
        };

        return self::browserFamily($ua) . " on {$os}";
    }

    public static function browserFamily(string $ua): string
    {
        return match (true) {
            (bool) preg_match('/BethanyHub\/[^\s]+\s*\((ios|ipados|macos|android);/i', $ua) => 'Bethany Hub app',
            str_contains($ua, 'Edg/')                                       => 'Edge',
            str_contains($ua, 'OPR/') || str_contains($ua, 'Opera')         => 'Opera',
            str_contains($ua, 'SamsungBrowser')                             => 'Samsung Internet',
            str_contains($ua, 'Firefox/') || str_contains($ua, 'FxiOS')     => 'Firefox',
            str_contains($ua, 'Chrome/') || str_contains($ua, 'CriOS')      => 'Chrome',
            str_contains($ua, 'Safari/')                                    => 'Safari',
            $ua === ''                                                      => 'Unknown browser',
            default                                                         => 'Other browser',
        };
    }

    public static function network(string $ip): ?string
    {
        if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
            $p = explode('.', $ip);
            return "{$p[0]}.{$p[1]}.{$p[2]}.0/24";
        }
        if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
            $bin = inet_pton($ip);
            return $bin === false ? null : inet_ntop(substr($bin, 0, 6) . str_repeat("\0", 10)) . '/48';
        }

        return null;
    }
}
