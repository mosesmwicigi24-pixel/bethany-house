<?php

namespace Tests\Feature;

use App\Mail\NewSignInDeviceMail;
use App\Models\User;
use App\Notifications\NewDeviceSignInNotification;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Routing\Middleware\ThrottleRequests;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Notification;
use PragmaRX\Google2FA\Google2FA;
use Tests\Concerns\SignsInForReal;
use Tests\TestCase;

class DeviceAssociationTest extends TestCase
{
    use RefreshDatabase, SignsInForReal;

    private const DEVICE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    private const DEVICE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    private const AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0 Safari/537.36';

    protected function setUp(): void
    {
        parent::setUp();
        $this->withoutMiddleware(ThrottleRequests::class);
        Mail::fake();
    }

    private function login(User $user, ?string $device, string $password = 'password', array $extraHeaders = [])
    {
        $this->app['auth']->forgetGuards();
        $this->defaultHeaders = [];
        $headers = ['User-Agent' => self::AGENT];
        if ($device !== null) $headers['X-Device-Id'] = $device;
        return $this->withServerVariables(['REMOTE_ADDR' => '41.90.10.5'])
            ->withHeaders(array_merge($headers, $extraHeaders))->postJson('/api/v1/admin/auth/login', ['email' => $user->email, 'password' => $password]);
    }

    private function loginOnUnassociatedDevice(User $user)
    {
        $first = $this->login($user, self::DEVICE_A)->assertOk()->assertJsonPath('location_capture', null);
        $this->withBearer($first->json('token'), 'PUT', '/api/v1/admin/profile/devices/' . $first->json('user.current_device.id') . '/association', ['decision' => 'accept'])->assertOk();
        $this->login($user, self::DEVICE_A)->assertOk()->assertJsonPath('location_capture', null);
        return $this->login($user, self::DEVICE_B)->assertOk();
    }

    public function test_known_device_is_not_alerted_but_missing_id_and_untrusted_country_are_unknown(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $user = $this->staffWithRoles(['admin']);
        $first = $this->login($user, self::DEVICE_A)->assertOk();
        $this->withBearer($first->json('token'), 'PUT', '/api/v1/admin/profile/devices/' . $first->json('user.current_device.id') . '/association', ['decision' => 'accept'])->assertOk();
        $this->login($user, self::DEVICE_A)->assertOk();
        Notification::assertNotSentTo($admin, NewDeviceSignInNotification::class);
        $this->login($user, null, 'password', ['CF-IPCountry' => 'US'])->assertOk();
        Notification::assertSentTo($admin, NewDeviceSignInNotification::class, function ($notification) use ($admin) {
            $data = $notification->toDatabase($admin);
            return !empty($data['data']['event_id']) && !str_contains($data['body'], 'US');
        });
    }

    public function test_same_network_different_device_notifies_active_super_admin_after_success(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $inactive = $this->staffWithRoles(['super_admin'], ['status' => 'inactive']);
        $other = $this->staffWithRoles(['admin']);
        $user = $this->staffWithRoles(['admin']);
        $first = $this->login($user, self::DEVICE_A)->assertOk()->assertJsonPath('user.current_device.association_status', 'pending');
        Notification::assertNothingSent();
        $id = $first->json('user.current_device.id');
        $this->withBearer($first->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$id}/association", ['decision' => 'accept', 'name' => 'Office Mac'])
            ->assertOk()->assertJsonPath('device.association_status', 'accepted')->assertJsonPath('device.label', 'Office Mac (Mac · Chrome)');

        $this->login($user, self::DEVICE_B)->assertOk()->assertJsonPath('user.current_device.association_status', 'pending');
        Mail::assertQueued(NewSignInDeviceMail::class, fn ($mail) => $mail->hasTo($user->email));
        Notification::assertSentTo($admin, NewDeviceSignInNotification::class, function ($notification) use ($admin) {
            $data = $notification->toDatabase($admin);
            return !empty($data['data']['event_id']) && str_contains($data['action_url'], 'device_sign_in_event=');
        });
        Notification::assertNotSentTo($inactive, NewDeviceSignInNotification::class);
        Notification::assertNotSentTo($other, NewDeviceSignInNotification::class);
    }

    public function test_shared_device_choice_is_per_account_and_declining_does_not_revoke_session(): void
    {
        Notification::fake();
        $firstUser = $this->staffWithRoles(['admin']);
        $secondUser = $this->staffWithRoles(['admin']);
        $first = $this->login($firstUser, self::DEVICE_A)->assertOk();
        $deviceId = $first->json('user.current_device.id');
        $this->withBearer($first->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$deviceId}/association", ['decision' => 'accept', 'name' => 'Private laptop'])->assertOk();
        $second = $this->login($secondUser, self::DEVICE_A)->assertOk()
            ->assertJsonPath('user.current_device.association_status', 'pending')
            ->assertJsonPath('user.current_device.name', null);
        $this->withBearer($second->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$deviceId}/association", ['decision' => 'decline'])->assertOk()
            ->assertJsonPath('device.association_status', 'declined');
        $this->withBearer($second->json('token'), 'GET', '/api/v1/admin/auth/me')->assertOk();
        $this->assertDatabaseHas('device_user', ['user_id' => $firstUser->id, 'device_id' => $deviceId, 'association_status' => 'accepted', 'association_name' => 'Private laptop']);
        $this->assertDatabaseHas('device_user', ['user_id' => $secondUser->id, 'device_id' => $deviceId, 'association_status' => 'declined']);

        $otherDevice = $this->login($firstUser, self::DEVICE_B)->json('user.current_device.id');
        $this->withBearer($second->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$otherDevice}/association", ['decision' => 'accept'])->assertNotFound();
    }

    public function test_personal_rename_and_sessions_never_reveal_or_change_another_accounts_label(): void
    {
        Notification::fake();
        $firstUser = $this->staffWithRoles(['admin']);
        $secondUser = $this->staffWithRoles(['admin']);
        $first = $this->login($firstUser, self::DEVICE_A)->assertOk();
        $id = $first->json('user.current_device.id');
        $this->withBearer($first->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$id}/association", ['decision' => 'accept', 'name' => 'First private name'])->assertOk();
        $second = $this->login($secondUser, self::DEVICE_A)->assertOk();
        $this->withBearer($second->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$id}", ['name' => 'Second private name'])
            ->assertOk()->assertJsonPath('device.name', 'Second private name');
        $this->withBearer($first->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$id}", ['name' => 'First renamed'])
            ->assertOk()->assertJsonPath('device.name', 'First renamed');
        $this->withBearer($second->json('token'), 'GET', '/api/v1/admin/profile/sessions')->assertOk()
            ->assertJsonMissing(['name' => 'First private name'])->assertJsonMissing(['name' => 'First renamed']);
        $this->assertDatabaseHas('device_user', ['user_id' => $secondUser->id, 'device_id' => $id, 'association_name' => 'Second private name']);
        $this->assertDatabaseMissing('devices', ['id' => $id, 'name' => 'First renamed']);
        $this->assertDatabaseMissing('activity_log', ['event' => 'device_named', 'description' => 'Device named "First renamed" (was "Second private name")']);
    }

    public function test_completed_sign_in_audit_records_the_account_scoped_device_and_time(): void
    {
        Notification::fake();
        $owner = $this->staffWithRoles(['admin']);
        $other = $this->staffWithRoles(['admin']);
        $first = $this->login($owner, self::DEVICE_A)->assertOk();
        $id = $first->json('user.current_device.id');
        $this->withBearer($first->json('token'), 'PUT', "/api/v1/admin/profile/devices/{$id}/association", ['decision' => 'accept', 'name' => 'Private office laptop'])->assertOk();
        $this->login($owner, self::DEVICE_A)->assertOk();
        $row = DB::table('activity_log')->where('subject_id', $owner->id)->where('event', 'admin_login')->latest('id')->first();
        $this->assertNotNull($row);
        $details = json_decode($row->properties, true, flags: JSON_THROW_ON_ERROR);
        $this->assertSame($id, $details['device_id']);
        $this->assertSame('Private office laptop', $details['device_name']);
        $this->assertSame('Private office laptop (Mac · Chrome)', $details['device_label']);
        $this->assertSame('accepted', $details['device_association_status']);
        $this->assertNotEmpty($details['signed_in_at']);
        $this->assertNotEmpty($row->created_at);
        $this->assertStringContainsString('Private office laptop', $row->description);
        $this->assertStringNotContainsString(self::DEVICE_A, $row->properties);
        $this->assertArrayNotHasKey('latitude', $details);
        $this->assertArrayNotHasKey('longitude', $details);

        // A different account using the same shared machine must not inherit
        // or leak the owner's personal label into its audit description.
        $this->login($other, self::DEVICE_A)->assertOk();
        $otherRow = DB::table('activity_log')->where('subject_id', $other->id)->where('event', 'admin_login')->latest('id')->first();
        $otherDetails = json_decode($otherRow->properties, true, flags: JSON_THROW_ON_ERROR);
        $this->assertNull($otherDetails['device_name']);
        $this->assertSame('pending', $otherDetails['device_association_status']);
        $this->assertStringNotContainsString('Private office laptop', $otherRow->description . $otherRow->properties);
    }

    public function test_same_network_device_histories_do_not_collide_and_removing_last_still_alerts(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $user = $this->staffWithRoles(['admin']);
        $first = $this->login($user, self::DEVICE_A)->assertOk();
        $firstId = $first->json('user.current_device.id');
        $second = $this->login($user, self::DEVICE_B)->assertOk();
        $secondId = $second->json('user.current_device.id');
        $this->assertDatabaseHas('login_devices', ['user_id' => $user->id, 'device_id' => $firstId]);
        $this->assertDatabaseHas('login_devices', ['user_id' => $user->id, 'device_id' => $secondId]);
        app(\App\Services\Auth\Devices::class)->remove($user, $firstId, $user);
        $this->assertDatabaseHas('login_devices', ['user_id' => $user->id, 'device_id' => $secondId]);
        app(\App\Services\Auth\Devices::class)->remove($user, $secondId, $user);
        Notification::fake();
        $this->login($user, self::DEVICE_A)->assertOk();
        Notification::assertSentTo($admin, NewDeviceSignInNotification::class);
    }

    public function test_real_database_bell_is_persisted_and_lock_screen_has_no_account_information(): void
    {
        $admin = $this->staffWithRoles(['super_admin']);
        $user = $this->staffWithRoles(['admin']);
        $first = $this->login($user, self::DEVICE_A)->assertOk();
        $this->withBearer($first->json('token'), 'PUT', '/api/v1/admin/profile/devices/' . $first->json('user.current_device.id') . '/association', ['decision' => 'accept'])->assertOk();
        $this->login($user, self::DEVICE_B)->assertOk();
        $row = DB::table('notifications')->where('notifiable_type', $admin->getMorphClass())->where('notifiable_id', $admin->id)
            ->where('type', NewDeviceSignInNotification::class)->first();
        $this->assertNotNull($row);
        $data = json_decode($row->data, true, flags: JSON_THROW_ON_ERROR);
        $this->assertStringNotContainsString($user->email, $data['body']);
        $this->assertStringContainsString('device_sign_in_event=', $data['action_url']);
        $notification = new NewDeviceSignInNotification(['event_id' => null]);
        $this->assertStringNotContainsString($user->email, json_encode($notification->toArray($admin)));
    }

    public function test_native_client_agents_are_labels_not_hardware_proof(): void
    {
        $this->assertSame('iPhone · Bethany Hub app', \App\Services\Auth\Devices::facts('BethanyHub/2.3 (ios; iPhone15,2)'));
        $this->assertSame('iPad · Bethany Hub app', \App\Services\Auth\Devices::facts('BethanyHub/2.3 (ipados; iPad13,4)'));
        $this->assertSame('Mac · Bethany Hub app', \App\Services\Auth\Devices::facts('BethanyHub/2.3 (macos; arm64)'));
        $this->assertSame('Android device · Bethany Hub app', \App\Services\Auth\Devices::facts('BethanyHub/2.3 (android; Pixel 9)'));
    }

    public function test_location_capture_is_one_time_token_scoped_and_visible_only_to_super_admin(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $user = $this->staffWithRoles(['admin']);
        $other = $this->staffWithRoles(['admin']);
        $login = $this->loginOnUnassociatedDevice($user);
        $event = $login->json('location_capture.event_id');
        $this->assertNotEmpty($event);
        $this->withBearer($login->json('token'), 'GET', '/api/v1/admin/auth/me')->assertOk()->assertJsonPath('location_capture.event_id', $event);
        $otherToken = $this->bearerFor($other);
        $this->withBearer($otherToken, 'PUT', "/api/v1/admin/profile/sign-in-location/{$event}", ['status' => 'denied'])->assertNotFound();
        $otherSession = $this->bearerFor($user);
        $this->withBearer($otherSession, 'PUT', "/api/v1/admin/profile/sign-in-location/{$event}", ['status' => 'denied'])->assertNotFound();
        $this->withBearer($login->json('token'), 'PUT', "/api/v1/admin/profile/sign-in-location/{$event}", [
            'status' => 'granted', 'latitude' => 100, 'longitude' => 36.8, 'accuracy_m' => 25, 'captured_at' => now()->toIso8601String(),
        ])->assertUnprocessable();
        $this->withBearer($login->json('token'), 'PUT', "/api/v1/admin/profile/sign-in-location/{$event}", [
            'status' => 'granted', 'latitude' => -1.29, 'longitude' => 36.8, 'accuracy_m' => 25, 'captured_at' => now()->toIso8601String(),
        ])->assertOk();
        $this->withBearer($login->json('token'), 'PUT', "/api/v1/admin/profile/sign-in-location/{$event}", ['status' => 'denied'])->assertNotFound();
        $this->withBearer($otherToken, 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertForbidden();
        $adminToken = $this->bearerFor($admin);
        $this->withBearer($adminToken, 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertOk()
            ->assertJsonPath('data.status', 'granted')->assertJsonPath('data.latitude', -1.29)
            ->assertJsonPath('data.source', 'device-reported')->assertJsonPath('data.account_email', $user->email)
            ->assertJsonPath('data.device', 'Mac · Chrome');
        $this->withBearer($login->json('token'), 'GET', '/api/v1/admin/auth/me')->assertOk()->assertJsonPath('location_capture', null);
        $this->travel(8)->days();
        $this->withBearer($this->bearerFor($admin), 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertNotFound();
        app(\App\Services\Auth\SignInLocation::class)->purgeExpired();
        $this->assertDatabaseMissing('device_sign_in_locations', ['id' => $event]);
    }

    public function test_location_denial_and_capture_window_are_explicit_and_do_not_block_sign_in(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $user = $this->staffWithRoles(['admin']);
        $first = $this->loginOnUnassociatedDevice($user);
        $event = $first->json('location_capture.event_id');
        $this->withBearer($first->json('token'), 'PUT', "/api/v1/admin/profile/sign-in-location/{$event}", ['status' => 'denied'])->assertOk();
        $this->withBearer($this->bearerFor($admin), 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertOk()
            ->assertJsonPath('data.status', 'denied')->assertJsonPath('data.latitude', null);
        $second = $this->login($user, self::DEVICE_B)->assertOk();
        $secondEvent = $second->json('location_capture.event_id');
        $this->travel(16)->minutes();
        $this->withBearer($second->json('token'), 'PUT', "/api/v1/admin/profile/sign-in-location/{$secondEvent}", ['status' => 'unavailable'])->assertNotFound();
        $this->withBearer($this->bearerFor($admin), 'GET', "/api/v1/admin/security/sign-in-locations/{$secondEvent}")->assertOk()
            ->assertJsonPath('data.status', 'unavailable');
    }

    public function test_the_completing_two_factor_request_device_is_checked(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $google = new Google2FA();
        $secret = $google->generateSecretKey();
        $user = $this->staffWithRoles(['admin'], ['two_factor_enabled' => true, 'two_factor_secret' => encrypt($secret)]);
        $initial = $this->login($user, self::DEVICE_A)->assertOk()->json();
        $first = $this->withServerVariables(['REMOTE_ADDR' => '41.90.10.5'])->withHeaders(['User-Agent' => self::AGENT, 'X-Device-Id' => self::DEVICE_A])
            ->postJson('/api/v1/admin/auth/2fa/verify', ['user_id' => $user->id, 'challenge' => $initial['challenge'], 'code' => $google->getCurrentOtp($secret)])->assertOk();
        $this->withBearer($first->json('token'), 'PUT', '/api/v1/admin/profile/devices/' . $first->json('user.current_device.id') . '/association', ['decision' => 'accept'])->assertOk();
        $next = $this->login($user, self::DEVICE_A)->assertOk()->json();
        Notification::assertNotSentTo($admin, NewDeviceSignInNotification::class);
        $this->withServerVariables(['REMOTE_ADDR' => '41.90.10.5'])->withHeaders(['User-Agent' => self::AGENT, 'X-Device-Id' => self::DEVICE_B])
            ->postJson('/api/v1/admin/auth/2fa/verify', ['user_id' => $user->id, 'challenge' => $next['challenge'], 'code' => $google->getCurrentOtp($secret)])->assertOk();
        Notification::assertSentTo($admin, NewDeviceSignInNotification::class);
        $audit = DB::table('activity_log')->where('subject_id', $user->id)->where('event', 'admin_login_2fa')->latest('id')->first();
        $auditDetails = json_decode($audit->properties, true, flags: JSON_THROW_ON_ERROR);
        $this->assertSame((int) DB::table('devices')->where('key_hash', hash('sha256', self::DEVICE_B))->value('id'), $auditDetails['device_id']);
        $this->assertNotEmpty($auditDetails['signed_in_at']);
    }

    public function test_location_view_requires_current_super_admin_role(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $user = $this->staffWithRoles(['admin']);
        $event = $this->loginOnUnassociatedDevice($user)->json('location_capture.event_id');
        $token = $this->bearerFor($admin);
        $this->withBearer($token, 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertOk();
        $user->update(['email' => 'updated-account@example.test']);
        $this->withBearer($token, 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertOk()
            ->assertJsonPath('data.account_email', 'updated-account@example.test');
        $admin->removeRole('super_admin');
        app(\Spatie\Permission\PermissionRegistrar::class)->forgetCachedPermissions();
        $this->withBearer($token, 'GET', "/api/v1/admin/security/sign-in-locations/{$event}")->assertForbidden();
    }

    public function test_bad_password_and_failed_two_factor_never_send_successful_login_alert(): void
    {
        Notification::fake();
        $admin = $this->staffWithRoles(['super_admin']);
        $google = new Google2FA();
        $secret = $google->generateSecretKey();
        $user = $this->staffWithRoles(['admin'], ['two_factor_enabled' => true, 'two_factor_secret' => encrypt($secret)]);
        $step = $this->login($user, self::DEVICE_A)->assertOk()->json();
        $verified = $this->withServerVariables(['REMOTE_ADDR' => '41.90.10.5'])->withHeaders(['User-Agent' => self::AGENT, 'X-Device-Id' => self::DEVICE_A])
            ->postJson('/api/v1/admin/auth/2fa/verify', ['user_id' => $user->id, 'challenge' => $step['challenge'], 'code' => $google->getCurrentOtp($secret)])->assertOk();
        $this->withBearer($verified->json('token'), 'PUT', '/api/v1/admin/profile/devices/' . $verified->json('user.current_device.id') . '/association', ['decision' => 'accept'])->assertOk();
        $this->login($user, self::DEVICE_B, 'wrong-password')->assertStatus(422);
        $challenge = $this->login($user, self::DEVICE_B)->assertOk()->json();
        $this->withServerVariables(['REMOTE_ADDR' => '41.90.10.5'])->withHeaders(['User-Agent' => self::AGENT, 'X-Device-Id' => self::DEVICE_B])
            ->postJson('/api/v1/admin/auth/2fa/verify', ['user_id' => $user->id, 'challenge' => $challenge['challenge'], 'code' => 'xxxxxx'])->assertStatus(422);
        Notification::assertNotSentTo($admin, NewDeviceSignInNotification::class);
        $this->withServerVariables(['REMOTE_ADDR' => '41.90.10.5'])->withHeaders(['User-Agent' => self::AGENT, 'X-Device-Id' => self::DEVICE_B])
            ->postJson('/api/v1/admin/auth/2fa/verify', ['user_id' => $user->id, 'challenge' => $challenge['challenge'], 'code' => $google->getCurrentOtp($secret)])->assertOk();
        Notification::assertSentTo($admin, NewDeviceSignInNotification::class);
    }
}
