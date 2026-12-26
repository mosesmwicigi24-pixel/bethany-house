<?php

namespace Tests\Feature;

use App\Models\Customer;
use App\Models\InterestCart;
use App\Models\Lead;
use App\Models\Order;
use App\Models\Quotation;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Role;
use Tests\TestCase;

class UnifiedCustomerDirectoryTest extends TestCase
{
    use RefreshDatabase;

    private const URL = '/api/v1/admin/customers/directory';

    private function acting(string $role = 'super_admin'): void
    {
        Artisan::call('permission:sync');
        $user = User::factory()->create();
        $user->assignRole(Role::findByName($role, 'sanctum'));
        Sanctum::actingAs($user->fresh());
    }

    private function contact(string $number, string $name): Customer
    {
        return Customer::create(['first_name' => $name, 'last_name' => 'Fixture', 'phone' => $number]);
    }

    private function snapshot(array $contacts, ?string $when = null): void
    {
        config(['services.neema.url' => 'https://neema.example.test', 'services.neema.directory_key' => str_repeat('a', 32)]);
        Http::fake(['neema.example.test/*' => Http::response(['version' => 1, 'generated_at' => $when ?? now()->toIso8601String(), 'count' => count($contacts), 'contacts' => $contacts])]);
    }

    private function neemaRow(string $phone, string $id, array $channels = ['whatsapp']): array
    {
        return ['source_key' => 'person:' . $id, 'person_id' => $id, 'phone' => $phone, 'name' => 'Neema Fixture', 'channels' => $channels, 'first_seen' => '2026-01-01T00:00:00Z', 'last_seen' => '2026-12-25T00:00:00Z'];
    }

    public function test_sources_deduplicate_purchases_scope_and_pagination(): void
    {
        $this->acting();
        $buyer = $this->contact('0711000001', 'Buyer');
        $other = $this->contact('+254711000001', 'Shared');
        $local = $this->contact('+254711000002', 'Local');
        Order::factory()->create(['customer_id' => $buyer->id, 'customer_phone' => '+254711000001', 'status' => 'completed', 'payment_status' => 'paid']);
        Order::factory()->create(['customer_id' => $local->id, 'customer_phone' => '+254711000002', 'status' => 'voided', 'payment_status' => 'paid']);
        Order::factory()->create(['customer_id' => null, 'user_id' => null, 'customer_phone' => '+256711000001', 'status' => 'confirmed']);
        Lead::create(['client_request_id' => 'dir-lead', 'intent' => 'quote', 'phone' => '0711000001', 'name' => 'Lead name']);
        InterestCart::create(['token' => 'dir-cart', 'channel' => 'web', 'last_channel' => 'messenger', 'phone' => '+254711000003', 'items' => [], 'name' => 'Cart Fixture']);
        DB::table('channel_touchpoints')->insert(['phone' => '254711000003', 'channel' => 'whatsapp', 'messages' => 1]);
        Quotation::create(['customer_phone' => '+254711000003', 'customer_first_name' => 'Quoted', 'status' => 'draft']);
        $this->snapshot([$this->neemaRow('+254711000003','00000000-0000-4000-8000-000000000001', ['instagram']), $this->neemaRow('+254711000004','00000000-0000-4000-8000-000000000002')]);
        $this->artisan('customers:sync-neema-directory')->assertSuccessful();

        $result = $this->getJson(self::URL . '?per_page=2')->assertOk()->assertJsonPath('total', 5)->assertJsonPath('last_page', 3)->assertJsonPath('summary.purchased', 2)->assertJsonPath('summary.enquiry', 3);
        $this->getJson(self::URL . '?purchase=purchased')->assertOk()->assertJsonPath('total', 2);
        $this->getJson(self::URL . '?purchase=enquiry')->assertOk()->assertJsonPath('total', 3);
        $row = $this->getJson(self::URL . '?search=0711000001')->assertOk()->assertJsonPath('total', 1)->json('data.0');
        $this->assertTrue($row['shared_phone']);
        $this->assertNull($row['name']);
        $this->assertEqualsCanonicalizing([$buyer->id, $other->id], array_column($row['customer_records'], 'id'));
        $this->assertSame(1, $row['purchases']);
        $this->postJson(self::URL . '/profile', ['phone' => '+254711000001', 'first_name' => 'Duplicate'])->assertConflict();
        $this->assertContains('web', $row['sources']);
        $this->assertContains('walk-in', $row['sources']);
        $cart = $this->getJson(self::URL . '?search=0711000003')->assertOk()->assertJsonPath('total', 1)->json('data.0');
        $this->assertEqualsCanonicalizing(['web','messenger','whatsapp','instagram','quotation'], $cart['sources']);
        $this->getJson(self::URL . '?source=instagram')->assertOk()->assertJsonPath('total', 1);
        $this->getJson(self::URL . '?source=quotation')->assertOk()->assertJsonPath('total', 1);
        $this->getJson(self::URL . '?source=chat')->assertOk()->assertJsonPath('total', 2);
        $this->getJson(self::URL . '?search=name')->assertOk()->assertJsonPath('total', 0);
        $this->getJson(self::URL . '?search=%25%25%25')->assertUnprocessable();
        $this->getJson(self::URL . '?per_page=2&page=3')->assertOk()->assertJsonCount(1, 'data');
        $this->getJson(self::URL . '?per_page=2&page=4')->assertOk()
            ->assertJsonPath('total', 5)->assertJsonPath('last_page', 3)
            ->assertJsonPath('current_page', 4)->assertJsonPath('summary.total', 5)->assertJsonCount(0, 'data');
        $this->getJson(self::URL . '?source=instagram&purchase=purchased')->assertOk()
            ->assertJsonPath('total', 0)->assertJsonPath('summary.total', 1)
            ->assertJsonPath('summary.enquiry', 1)->assertJsonCount(0, 'data');
        $this->getJson(self::URL . '?source=instagram&purchase=enquiry&sort=name_asc')->assertOk()
            ->assertJsonPath('total', 1)->assertJsonPath('summary.purchased', 0)
            ->assertJsonPath('data.0.phone', '+254711000003')
            ->assertJsonMissingPath('data.0.summary_total');
        $firstPage = $this->getJson(self::URL . '?sort=name_asc&per_page=2')->assertOk()->json('data');
        $secondPage = $this->getJson(self::URL . '?sort=name_asc&per_page=2&page=2')->assertOk()->json('data');
        $this->assertEmpty(array_intersect(array_column($firstPage, 'directory_key'), array_column($secondPage, 'directory_key')));
        $this->getJson('/api/v1/admin/customers')->assertOk()->assertJsonPath('directory_available', true)->assertJsonPath('total', 3);
        $this->acting('pos_clerk');
        $this->getJson(self::URL)->assertForbidden();
        $this->acting('outlet_manager');
        $this->getJson(self::URL)->assertForbidden();
    }

    public function test_sync_failure_and_older_snapshot_preserve_previous_rows_and_profile_is_idempotent(): void
    {
        $this->acting();
        $phone = '+254711000099';
        config(['services.neema.url' => 'https://neema.example.test', 'services.neema.directory_key' => str_repeat('a', 32)]);
        Http::fakeSequence('neema.example.test/*')
            ->push(['version' => 1, 'generated_at' => now()->subMinutes(10)->toIso8601String(), 'count' => 1, 'contacts' => [$this->neemaRow($phone, '00000000-0000-4000-8000-000000000009')]])
            ->push(['version' => 1, 'generated_at' => now()->subMinutes(5)->toIso8601String(), 'count' => 2, 'contacts' => []])
            ->push(['version' => 1, 'generated_at' => now()->subMinutes(4)->toIso8601String(), 'count' => 0, 'contacts' => []])
            ->push([], 503)
            ->push(['version' => 1, 'generated_at' => now()->subMinutes(15)->toIso8601String(), 'count' => 1, 'contacts' => [$this->neemaRow('+254711000098', '00000000-0000-4000-8000-000000000008')]]);
        $this->artisan('customers:sync-neema-directory')->assertSuccessful();
        $this->artisan('customers:sync-neema-directory')->assertFailed();
        $this->artisan('customers:sync-neema-directory')->assertFailed();
        $this->artisan('customers:sync-neema-directory')->assertFailed();
        $this->assertDatabaseHas('neema_directory_contacts', ['phone' => $phone]);
        $this->artisan('customers:sync-neema-directory')->assertSuccessful();
        $this->assertDatabaseHas('neema_directory_contacts', ['phone' => $phone]);
        $input = ['phone' => $phone, 'first_name' => 'Fictional', 'last_name' => 'Buyer'];
        $id = $this->postJson(self::URL . '/profile', $input)->assertCreated()->json('customer_id');
        $this->postJson(self::URL . '/profile', $input)->assertOk()->assertJsonPath('customer_id', $id)->assertJsonPath('created', false);
        $this->assertSame(1, Customer::where('phone', $phone)->count());
        $this->assertDatabaseHas('customers', ['id' => $id, 'user_id' => null, 'wa_marketing_opt_out' => true]);
        $this->getJson(self::URL . '?search=' . substr($phone, 1))->assertOk()->assertJsonPath('total', 1);
        $portal = User::factory()->customer()->create(['phone' => '+254711000097', 'first_name' => 'Portal fixture']);
        $this->getJson(self::URL . '?search=0711000097')->assertOk()->assertJsonPath('total', 1)->assertJsonPath('data.0.sources.0', 'registered');
        $this->postJson(self::URL . '/profile', ['phone' => $portal->phone, 'first_name' => 'Portal'])->assertConflict();
    }
}
