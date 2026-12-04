<?php

namespace Tests\Feature;

use Tests\TestCase;

/** Native apps Step 2: the app-link association files, served only once configured. */
class WellKnownAppLinksTest extends TestCase
{
    private const AASA  = '/.well-known/apple-app-site-association';
    private const LINKS = '/.well-known/assetlinks.json';

    public function test_apple_file_is_absent_until_the_team_id_is_set(): void
    {
        config(['applinks.apple.team_id' => null]);

        $this->get(self::AASA)->assertStatus(404);
    }

    public function test_apple_file_lists_the_app_and_the_console_paths(): void
    {
        config(['applinks.apple.team_id' => 'ABCDE12345', 'applinks.apple.bundle_id' => 'ke.co.bethanyhouse.hub']);

        $res = $this->get(self::AASA)->assertOk()->assertHeader('Content-Type', 'application/json');

        $res->assertJsonPath('applinks.details.0.appIDs.0', 'ABCDE12345.ke.co.bethanyhouse.hub');
        $res->assertJsonPath('webcredentials.apps.0', 'ABCDE12345.ke.co.bethanyhouse.hub');
        $components = $res->json('applinks.details.0.components');
        $this->assertContains(['/' => '/admin/*'], $components);
        $this->assertContains(['/' => '/admin/pay/*', 'exclude' => true], $components, 'customer pages stay in the browser');
    }

    public function test_android_file_is_absent_until_a_fingerprint_is_set(): void
    {
        config(['applinks.android.sha256_fingerprints' => [], 'applinks.android.tailors_sha256_fingerprints' => []]);

        $this->get(self::LINKS)->assertStatus(404);
    }

    public function test_android_file_lists_the_package_and_fingerprints(): void
    {
        config(['applinks.android.package' => 'ke.co.bethanyhouse.hub', 'applinks.android.sha256_fingerprints' => ['AA:BB', 'CC:DD']]);

        $this->get(self::LINKS)->assertOk()
            ->assertJsonPath('0.target.package_name', 'ke.co.bethanyhouse.hub')
            ->assertJsonPath('0.target.sha256_cert_fingerprints', ['AA:BB', 'CC:DD'])
            ->assertJsonPath('0.relation.0', 'delegate_permission/common.handle_all_urls');
    }

    public function test_the_default_tailors_package_is_the_one_the_android_app_ships_as(): void
    {
        // Read from the build file, not repeated here: a rename on one side
        // only is exactly the fault this guards (passkeys refused in the app).
        $gradle = file_get_contents(base_path('../android/app/build.gradle.kts'));
        $this->assertSame(1, preg_match('/create\("tailors"\)\s*\{.*?applicationId\s*=\s*"([^"]+)"/s', $gradle, $m));

        $fresh = require base_path('config/applinks.php');
        if (getenv('ANDROID_TAILORS_PACKAGE') === false) {
            $this->assertSame($m[1], $fresh['android']['tailors_package']);
        }
        $this->assertSame('com.tailorshub.com', $m[1]);
    }

    public function test_android_file_keeps_hub_and_tailors_as_separate_targets(): void
    {
        config(['applinks.android.package' => 'ke.co.bethanyhouse.hub', 'applinks.android.sha256_fingerprints' => ['HUB'],
            'applinks.android.tailors_package' => 'com.tailorshub.com', 'applinks.android.tailors_sha256_fingerprints' => ['TAILORS']]);
        $this->get(self::LINKS)->assertOk()
            ->assertJsonPath('0.target.package_name', 'ke.co.bethanyhouse.hub')
            ->assertJsonPath('0.target.sha256_cert_fingerprints', ['HUB'])
            ->assertJsonPath('1.target.package_name', 'com.tailorshub.com')
            ->assertJsonPath('1.target.sha256_cert_fingerprints', ['TAILORS'])
            ->assertJsonPath('1.relation.1', 'delegate_permission/common.get_login_creds');
    }
}
