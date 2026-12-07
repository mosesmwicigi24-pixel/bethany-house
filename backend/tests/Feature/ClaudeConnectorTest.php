<?php

namespace Tests\Feature;

use App\Models\Order;
use App\Models\PersonalAccessToken;
use App\Models\User;
use App\Services\Auth\StepUp;
use App\Services\Connector\ReportCatalog;
use App\Support\ConnectorToken;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

/**
 * The Claude connector (owner, 2026-12-07).
 *
 *  - Only the owner can make its token, behind step-up; it is shown once.
 *  - The token works at /api/v1/mcp and at NOTHING else.
 *  - It reads reports through the Hub's own report routes and writes nothing.
 *  - Customer phone numbers and emails never come back through it.
 *  - It stops with the owner's role, the switch, a revoke, or its date.
 */
class ClaudeConnectorTest extends TestCase
{
    use RefreshDatabase;

    private const MCP = '/api/v1/mcp';

    protected function setUp(): void
    {
        parent::setUp();
        Artisan::call('permission:sync');
    }

    private function person(string $role): User
    {
        $u = User::factory()->create(['status' => 'active', 'user_type' => 'staff', 'first_name' => 'Made', 'last_name' => 'Up']);
        $u->assignRole($role);

        return $u;
    }

    /** The owner makes a token the way the profile page does; returns its plain text. */
    private function connect(User $owner): string
    {
        Sanctum::actingAs($owner);
        app(StepUp::class)->confirmFor($owner, null);
        $plain = $this->postJson('/api/v1/admin/profile/connector')->assertCreated()->json('token');
        // Drop the test's stand-in session: from here only the real token speaks.
        $this->app['auth']->forgetGuards();

        return $plain;
    }

    private function rpc(string $token, string $method, array $params = [], int $id = 1)
    {
        return $this->withHeaders(['Authorization' => "Bearer {$token}", 'Accept' => 'application/json'])
            ->postJson(self::MCP, ['jsonrpc' => '2.0', 'id' => $id, 'method' => $method, 'params' => $params]);
    }

    private function tool(string $token, string $name, array $arguments = []): array
    {
        $res = $this->rpc($token, 'tools/call', ['name' => $name, 'arguments' => $arguments])->assertOk();
        $this->app['auth']->forgetGuards();

        return ['isError' => $res->json('result.isError'), 'data' => json_decode($res->json('result.content.0.text'), true), 'raw' => $res->json('result.content.0.text')];
    }

    // ── who may set it up ────────────────────────────────────────────────

    public function test_only_the_owner_can_make_the_token_and_only_after_step_up(): void
    {
        foreach (['admin', 'accountant', 'outlet_manager', 'tailor'] as $role) {
            $u = $this->person($role);
            Sanctum::actingAs($u);
            app(StepUp::class)->confirmFor($u, null);
            $this->getJson('/api/v1/admin/profile/connector')->assertStatus(403);
            $this->postJson('/api/v1/admin/profile/connector')->assertStatus(403);
            $this->deleteJson('/api/v1/admin/profile/connector')->assertStatus(403);
        }
        $this->assertSame(0, PersonalAccessToken::where('name', ConnectorToken::NAME)->count());

        $owner = $this->person('super_admin');
        Sanctum::actingAs($owner);
        $this->postJson('/api/v1/admin/profile/connector')->assertStatus(403);   // no step-up yet
        $this->assertSame(0, PersonalAccessToken::where('name', ConnectorToken::NAME)->count());
    }

    public function test_the_token_is_shown_once_carries_one_ability_and_a_new_one_replaces_the_old(): void
    {
        $owner = $this->person('super_admin');
        $first = $this->connect($owner);

        $row = PersonalAccessToken::where('name', ConnectorToken::NAME)->sole();
        $this->assertSame([ConnectorToken::ABILITY], $row->abilities);
        $this->assertTrue($row->expires_at->between(now()->addDays(89), now()->addDays(91)));

        Sanctum::actingAs($owner);
        $shown = $this->getJson('/api/v1/admin/profile/connector')->assertOk();
        $this->assertTrue($shown->json('data.active'));
        $this->assertStringNotContainsString(explode('|', $first)[1], $shown->getContent());   // never shown again
        $this->app['auth']->forgetGuards();

        $second = $this->connect($owner);
        $this->assertSame(1, PersonalAccessToken::where('name', ConnectorToken::NAME)->count());
        $this->rpc($first, 'ping')->assertStatus(401);
        $this->app['auth']->forgetGuards();
        $this->rpc($second, 'ping')->assertOk();
    }

    // ── the protocol ─────────────────────────────────────────────────────

    public function test_it_speaks_the_protocol_a_connector_expects(): void
    {
        $token = $this->connect($this->person('super_admin'));

        $init = $this->rpc($token, 'initialize', ['protocolVersion' => '2025-03-26', 'capabilities' => (object) [], 'clientInfo' => ['name' => 'test', 'version' => '1']])->assertOk();
        $this->assertSame('2.0', $init->json('jsonrpc'));
        $this->assertSame('2025-03-26', $init->json('result.protocolVersion'));
        $this->assertArrayHasKey('tools', $init->json('result.capabilities'));
        $this->assertSame('2025-06-18', $this->rpc($token, 'initialize', ['protocolVersion' => '1999-01-01'])->json('result.protocolVersion'));

        // A notification has no id and gets no body.
        $this->withHeaders(['Authorization' => "Bearer {$token}"])
            ->postJson(self::MCP, ['jsonrpc' => '2.0', 'method' => 'notifications/initialized'])->assertStatus(202);

        $tools = $this->rpc($token, 'tools/list')->assertOk()->json('result.tools');
        $this->assertSame(['list_reports', 'get_report'], array_column($tools, 'name'));
        foreach ($tools as $t) {
            $this->assertTrue($t['annotations']['readOnlyHint']);
            $this->assertFalse($t['annotations']['destructiveHint']);
        }

        $this->assertSame(-32601, $this->rpc($token, 'resources/list')->assertOk()->json('error.code'));
        $this->withHeaders(['Authorization' => "Bearer {$token}"])->call('POST', self::MCP, [], [], [], ['CONTENT_TYPE' => 'application/json'], 'not json')->assertStatus(400);
        $this->getJson(self::MCP)->assertStatus(405);
    }

    // ── what it reads ────────────────────────────────────────────────────

    public function test_it_lists_the_reports_and_reads_one_with_the_figure_the_screen_shows(): void
    {
        $owner = $this->person('super_admin');
        Order::factory()->create(['sales_bucket' => 'till', 'status' => 'confirmed', 'payment_status' => 'paid', 'currency_code' => 'KES', 'total_amount' => 1000]);
        Order::factory()->create(['sales_bucket' => 'web',  'status' => 'confirmed', 'payment_status' => 'paid', 'currency_code' => 'KES', 'total_amount' => 2500]);
        $token = $this->connect($owner);

        $list = $this->tool($token, 'list_reports');
        $this->assertFalse($list['isError']);
        $names = array_column($list['data']['reports'], 'report');
        foreach (['sales/summary', 'financial/profit-loss', 'executive', 'inventory/stock-on-hand', 'production/summary', 'drill/{metric}'] as $expected) {
            $this->assertContains($expected, $names);
        }
        foreach ($names as $n) {
            $this->assertStringStartsNotWith('pdf/', $n);
            $this->assertNotContains(explode('/', $n)[0], ['schedules', 'outreach-log']);
        }

        // The same route, asked directly by the owner's own session: one figure.
        $query = ['start_date' => now()->subDay()->toDateString(), 'end_date' => now()->addDay()->toDateString()];
        Sanctum::actingAs($owner);
        $screen = $this->getJson('/api/v1/admin/reports/sales/summary?' . http_build_query($query))->assertOk()->json();
        $this->app['auth']->forgetGuards();

        $read = $this->tool($token, 'get_report', ['report' => 'sales/summary', 'query' => $query]);
        $this->assertFalse($read['isError'], (string) $read['raw']);
        $this->assertEquals($screen, $read['data']);
        $this->assertStringContainsString('3500', (string) $read['raw']);
    }

    public function test_it_reads_nothing_that_is_not_a_report_and_never_a_file(): void
    {
        $token = $this->connect($this->person('super_admin'));

        foreach (['', '../orders', 'sales/summary/../../orders', '/api/v1/admin/orders', 'orders', 'pdf/sales', 'schedules',
            'outreach-log', 'sales/summary?x=1', 'https://example.test/x', 'sales summary'] as $bad) {
            $out = $this->tool($token, 'get_report', ['report' => $bad]);
            $this->assertTrue($out['isError'], "should refuse: {$bad}");
            $this->assertNull(ReportCatalog::match($bad), $bad);
        }
        $this->assertTrue($this->tool($token, 'delete_everything')['isError']);

        // A report asked for as a file is read as the report, not downloaded.
        $out = $this->tool($token, 'get_report', ['report' => 'sales/summary', 'query' => ['export' => 'csv', 'format' => 'csv']]);
        $this->assertFalse($out['isError']);
        $this->assertIsArray($out['data']);
    }

    public function test_customer_phone_numbers_and_emails_never_come_back(): void
    {
        $owner = $this->person('super_admin');
        Order::factory()->create(['sales_bucket' => 'till', 'status' => 'confirmed', 'payment_status' => 'paid', 'currency_code' => 'KES',
            'total_amount' => 900, 'customer_first_name' => 'Made-up', 'customer_last_name' => 'Buyer', 'customer_phone' => '0700111222', 'customer_email' => 'buyer@example.test']);
        $token = $this->connect($owner);
        $query = ['start_date' => now()->subDay()->toDateString(), 'end_date' => now()->addDay()->toDateString()];

        $seen = 0;
        foreach (['sales/ledger', 'sales/by-customer', 'explorer/orders', 'customers/summary', 'executive'] as $report) {
            $out = $this->tool($token, 'get_report', ['report' => $report, 'query' => $query]);
            if ($out['isError']) {
                continue;
            }
            $seen++;
            $this->assertStringNotContainsString('0700111222', (string) $out['raw'], $report);
            $this->assertStringNotContainsString('buyer@example.test', (string) $out['raw'], $report);
        }
        $this->assertGreaterThanOrEqual(3, $seen, 'too few reports answered to prove anything');
    }

    public function test_reading_a_report_changes_nothing_in_the_hub(): void
    {
        $owner = $this->person('super_admin');
        Order::factory()->create(['sales_bucket' => 'till', 'status' => 'confirmed', 'payment_status' => 'paid', 'currency_code' => 'KES', 'total_amount' => 500]);
        $token = $this->connect($owner);
        $before = [DB::table('orders')->count(), DB::table('orders')->max('updated_at'), DB::table('payments')->count(), DB::table('products')->count()];

        foreach (array_column($this->tool($token, 'list_reports')['data']['reports'], 'report') as $report) {
            if (! str_contains($report, '{')) {
                $this->tool($token, 'get_report', ['report' => $report]);
            }
        }

        $this->assertSame($before, [DB::table('orders')->count(), DB::table('orders')->max('updated_at'), DB::table('payments')->count(), DB::table('products')->count()]);
    }

    // ── the fence ────────────────────────────────────────────────────────

    public function test_the_token_opens_no_other_door_in_the_hub(): void
    {
        $token = $this->connect($this->person('super_admin'));
        $auth  = ['Authorization' => "Bearer {$token}", 'Accept' => 'application/json'];

        foreach ([
            ['GET', '/api/v1/admin/profile'], ['GET', '/api/v1/admin/orders'], ['GET', '/api/v1/admin/customers'],
            ['GET', '/api/v1/admin/reports/sales/summary'], ['GET', '/api/v1/admin/users'], ['GET', '/api/v1/admin/profile/connector'],
            ['POST', '/api/v1/admin/profile/connector'], ['DELETE', '/api/v1/admin/profile/connector'],
            ['POST', '/api/v1/admin/channels'], ['POST', '/api/v1/admin/profile/sessions/revoke-all'], ['PUT', '/api/v1/admin/profile'], ['POST', '/api/v1/admin/profile/password'],
        ] as [$verb, $url]) {
            $this->withHeaders($auth)->json($verb, $url, [])->assertStatus(403);
            $this->app['auth']->forgetGuards();
        }
        $this->assertSame(1, PersonalAccessToken::where('name', ConnectorToken::NAME)->count());
    }

    public function test_an_ordinary_signed_in_session_is_not_a_connector(): void
    {
        $owner = $this->person('super_admin');
        $session = $owner->createToken('web', ['*'])->plainTextToken;
        $this->rpc($session, 'tools/list')->assertStatus(403);
        $this->app['auth']->forgetGuards();
        $this->flushHeaders();
        $this->postJson(self::MCP, ['jsonrpc' => '2.0', 'id' => 1, 'method' => 'tools/list'])->assertStatus(401);
    }

    // ── how it stops ─────────────────────────────────────────────────────

    public function test_it_stops_when_revoked_switched_off_expired_or_the_holder_is_no_longer_the_owner(): void
    {
        $owner = $this->person('super_admin');
        $token = $this->connect($owner);
        $this->rpc($token, 'ping')->assertOk();
        $this->app['auth']->forgetGuards();

        config(['security.connector.enabled' => false]);
        $this->assertContains($this->rpc($token, 'ping')->status(), [401, 403]);
        $this->app['auth']->forgetGuards();
        config(['security.connector.enabled' => true]);

        $owner->syncRoles(['admin']);
        $this->assertContains($this->rpc($token, 'ping')->status(), [401, 403]);
        $this->app['auth']->forgetGuards();
        $owner->syncRoles(['super_admin']);

        $this->travel(ConnectorToken::days() + 1)->days();
        $this->rpc($token, 'ping')->assertStatus(401);
        $this->app['auth']->forgetGuards();
        $this->travelBack();

        Sanctum::actingAs($owner);
        $this->deleteJson('/api/v1/admin/profile/connector')->assertOk()->assertJsonPath('data.active', false);
        $this->app['auth']->forgetGuards();
        $this->rpc($token, 'ping')->assertStatus(401);
    }
}
