<?php

namespace Tests\Feature;

use App\Models\Customer;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use Tests\TestCase;

final class NeemaContactSyncTest extends TestCase
{
    use RefreshDatabase;

    private const KEY = 'fixture-key-for-contact-sync-tests-only';
    private const PHONE = '+254711000909';

    private function sync(string $person, array $data = [])
    {
        return $this->withToken(self::KEY)->putJson("/api/v1/neema/contacts/{$person}",
            array_replace(['name' => 'Nora Fixture', 'phone' => self::PHONE], $data));
    }

    public function test_disabled_and_unauthorized_requests_cannot_write_contacts(): void
    {
        $person = (string) Str::uuid();
        $this->sync($person)->assertNotFound();
        config(['services.neema.contact_sync_key' => self::KEY]);
        $this->withToken('different-fixture-key')->putJson("/api/v1/neema/contacts/{$person}", [])->assertForbidden();
        $this->assertDatabaseCount('neema_contact_links', 0);
        $this->assertDatabaseCount('customers', 0);
    }

    public function test_creation_and_replays_have_one_contact_and_do_not_opt_in_to_marketing(): void
    {
        config(['services.neema.contact_sync_key' => self::KEY]);
        $person = (string) Str::uuid();
        $first = $this->sync($person)->assertOk()->assertJsonPath('status', 'linked')->json('customer_id');
        $this->sync($person)->assertOk()->assertJsonPath('customer_id', $first);
        $this->assertDatabaseCount('neema_contact_links', 1);
        $this->assertDatabaseCount('customers', 1);
        $this->assertDatabaseHas('customers', ['id' => $first, 'phone' => self::PHONE, 'wa_marketing_opt_out' => true]);
    }

    public function test_existing_local_number_links_and_duplicate_matches_require_review(): void
    {
        config(['services.neema.contact_sync_key' => self::KEY]);
        $customer = Customer::create(['first_name' => 'Nora', 'last_name' => 'Fixture', 'phone' => self::PHONE]);
        DB::table('customers')->where('id', $customer->id)->update(['phone' => '0711000909']);
        $this->sync((string) Str::uuid())->assertOk()->assertJsonPath('customer_id', $customer->id);
        Customer::create(['first_name' => 'Amina', 'last_name' => 'Example', 'phone' => self::PHONE]);
        $this->sync((string) Str::uuid())->assertOk()->assertExactJson(['status' => 'shared_phone']);
        $this->assertDatabaseCount('customers', 2);
        $this->assertDatabaseCount('neema_contact_links', 1);
    }

    public function test_a_changed_hub_name_requires_fresh_staff_confirmation(): void
    {
        config(['services.neema.contact_sync_key' => self::KEY]);
        $customer = Customer::create(['first_name' => 'Nora', 'last_name' => 'Demo', 'phone' => self::PHONE]);
        $person = (string) Str::uuid();
        $pending = $this->sync($person)->assertOk()->assertJsonPath('status', 'verify_name')->json();
        $customer->update(['last_name' => 'Verified']);
        $fresh = $this->sync($person, ['confirmation' => $pending['confirmation']])->assertOk()
            ->assertJsonPath('status', 'verify_name')->json();
        $this->assertDatabaseCount('neema_contact_links', 0);
        $this->sync($person, ['confirmation' => $fresh['confirmation']])->assertOk()
            ->assertJsonPath('hub_name', 'Nora Verified')->assertJsonPath('customer_id', $customer->id);
        $this->assertDatabaseHas('neema_contact_links', ['person_id' => $person, 'link_method' => 'staff_confirmed']);
    }

    public function test_a_number_in_a_legacy_multi_number_field_is_not_duplicated(): void
    {
        config(['services.neema.contact_sync_key' => self::KEY]);
        $customer = Customer::create(['first_name' => 'Nora', 'last_name' => 'Fixture']);
        DB::table('customers')->where('id', $customer->id)->update(['phone' => '0722 000 009 / 0711 000 909']);
        $this->sync((string) Str::uuid())->assertOk()->assertJsonPath('customer_id', $customer->id);
        $this->assertDatabaseCount('customers', 1);
    }

    public function test_archived_contacts_are_not_recreated(): void
    {
        config(['services.neema.contact_sync_key' => self::KEY]);
        $customer = Customer::create(['first_name' => 'Nora', 'last_name' => 'Fixture', 'phone' => self::PHONE]);
        $customer->delete();
        $this->sync((string) Str::uuid())->assertOk()->assertExactJson(['status' => 'inactive_contact']);
        $this->assertDatabaseCount('customers', 1);
        $this->assertDatabaseCount('neema_contact_links', 0);
    }
}
