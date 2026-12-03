<?php

namespace Tests\Feature;

use App\Models\Channel;
use App\Models\ChannelMessage;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

/**
 * Who can see which conversation (owner, 2026-12-03).
 *
 *  - Staff see only the conversations they are in. One they are not in
 *    answers exactly as one that was never created — on every route.
 *  - Admin and super admin can list every SPACE with its members, and add or
 *    remove people. Names and members only: no message text.
 *  - To read a space they must add themselves, which the space announces.
 *  - Direct messages are nobody's but the two people in them.
 */
class ChannelPrivacyTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Artisan::call('permission:sync');
    }

    private function person(string $first, ?string $role = null): User
    {
        $u = User::factory()->create(['status' => 'active', 'user_type' => 'staff', 'first_name' => $first, 'last_name' => 'Staff']);
        if ($role) {
            $u->assignRole($role);
        }

        return $u;
    }

    private function channel(string $name, string $type, User ...$members): Channel
    {
        $c = Channel::create(['name' => $name, 'type' => $type, 'created_by' => $members[0]->id]);
        foreach ($members as $m) {
            DB::table('channel_members')->insert(['channel_id' => $c->id, 'user_id' => $m->id, 'role' => 'member', 'created_at' => now(), 'updated_at' => now()]);
        }

        return $c;
    }

    private function say(Channel $c, User $u, string $body): ChannelMessage
    {
        return ChannelMessage::create(['channel_id' => $c->id, 'user_id' => $u->id, 'type' => 'text', 'body' => $body]);
    }

    public function test_a_space_you_are_not_in_answers_exactly_like_one_that_does_not_exist(): void
    {
        $ann   = $this->person('Ann', 'pos_clerk');
        $ben   = $this->person('Ben', 'tailor');
        $space = $this->channel('Buying', 'space', $ann);
        $msg   = $this->say($space, $ann, 'Supplier terms are confidential');
        $ghost = $space->id + 9999;

        Sanctum::actingAs($ben);

        $base = '/api/v1/admin/channels';
        $calls = fn (int $id) => [
            ['getJson',    "$base/$id", []],
            ['getJson',    "$base/$id/messages", []],
            ['postJson',   "$base/$id/messages", ['body' => 'hello']],
            ['patchJson',  "$base/$id", ['name' => 'Mine now']],
            ['deleteJson', "$base/$id", []],
            ['postJson',   "$base/$id/members", ['user_id' => $ben->id]],
            ['deleteJson', "$base/$id/members/{$ann->id}", []],
            ['postJson',   "$base/$id/read", []],
            ['patchJson',  "$base/$id/messages/{$msg->id}", ['body' => 'x']],
            ['deleteJson', "$base/$id/messages/{$msg->id}", []],
            ['postJson',   "$base/$id/messages/{$msg->id}/react", ['emoji' => '👍']],
            ['postJson',   "$base/$id/acknowledge", []],
            ['postJson',   "$base/$id/notice-dismiss", []],
            ['postJson',   "$base/$id/assist", ['action' => 'summarise']],
        ];

        $real    = $calls($space->id);
        $missing = $calls($ghost);
        foreach ($real as $i => [$verb, $url, $body]) {
            $there    = $this->{$verb}($url, $body);
            $notThere = $this->{$missing[$i][0]}($missing[$i][1], $missing[$i][2]);

            $there->assertStatus(404);
            $this->assertSame($notThere->status(), $there->status(), $url);
            $this->assertSame($notThere->json('message'), $there->json('message'), $url);
        }

        // Nothing moved, and neither list nor search lets it show.
        $this->assertSame('Buying', $space->fresh()->name);
        $this->assertSame(1, DB::table('channel_members')->where('channel_id', $space->id)->count());
        $this->assertSame([], $this->getJson($base)->json('channels'));
        $this->assertSame([], $this->getJson("$base/search?q=confidential")->json('hits'));
    }

    public function test_only_admin_and_super_admin_can_list_every_space(): void
    {
        $ann = $this->person('Ann', 'pos_clerk');
        $this->channel('Buying', 'space', $ann);

        foreach (['tailor', 'pos_clerk', 'outlet_manager', 'accountant'] as $role) {
            Sanctum::actingAs($this->person('Staff', $role));
            $this->getJson('/api/v1/admin/channels/spaces/all')->assertStatus(404);
        }
        foreach (['admin', 'super_admin'] as $role) {
            Sanctum::actingAs($this->person('Boss', $role));
            $this->getJson('/api/v1/admin/channels/spaces/all')->assertOk()->assertJsonCount(1, 'spaces');
        }
    }

    public function test_the_list_names_spaces_and_members_and_never_a_direct_message_a_record_thread_or_any_text(): void
    {
        $admin = $this->person('Boss', 'admin');
        $ann   = $this->person('Ann', 'pos_clerk');
        $ben   = $this->person('Ben', 'tailor');

        $space = $this->channel('Buying', 'space', $ann, $ben);
        $this->say($space, $ann, 'Supplier terms are confidential');
        $dm = $this->channel('', 'dm', $ann, $ben);
        $this->say($dm, $ann, 'Between the two of us');
        $thread = $this->channel('Order thread', 'space', $ann);
        $thread->forceFill(['context_type' => 'order', 'context_id' => 77])->save();

        Sanctum::actingAs($admin);
        $res = $this->getJson('/api/v1/admin/channels/spaces/all')->assertOk();

        $this->assertSame([$space->id], array_column($res->json('spaces'), 'id'));
        $row = $res->json('spaces.0');
        $this->assertFalse($row['is_member']);
        $this->assertEqualsCanonicalizing(['Ann Staff', 'Ben Staff'], array_column($row['members'], 'name'));
        $this->assertStringNotContainsString('confidential', $res->getContent());
        $this->assertStringNotContainsString('Between the two', $res->getContent());
        $this->assertArrayNotHasKey('last_message', $row);
    }

    public function test_an_admin_outside_a_space_can_change_who_is_in_it_but_not_read_it(): void
    {
        $admin = $this->person('Boss', 'admin');
        $ann   = $this->person('Ann', 'pos_clerk');
        $ben   = $this->person('Ben', 'tailor');
        $cara  = $this->person('Cara', 'tailor');
        $space = $this->channel('Buying', 'space', $ann, $ben);
        $this->say($space, $ann, 'Supplier terms are confidential');

        Sanctum::actingAs($admin);
        $base = "/api/v1/admin/channels/{$space->id}";

        // Reading is still a member's.
        $this->getJson("$base/messages")->assertStatus(404);
        $this->getJson($base)->assertStatus(404);
        $this->postJson("$base/messages", ['body' => 'hello'])->assertStatus(404);

        // Membership is theirs to set, and the space says who did it.
        $this->postJson("$base/members", ['user_id' => $cara->id])->assertOk();
        $this->deleteJson("$base/members/{$ben->id}")->assertOk();

        $ids = DB::table('channel_members')->where('channel_id', $space->id)->pluck('user_id')->all();
        $this->assertEqualsCanonicalizing([$ann->id, $cara->id], $ids);
        $this->assertTrue(ChannelMessage::where('channel_id', $space->id)->where('type', 'system')
            ->where('body', 'Cara was added to this space by Boss.')->exists());
    }

    public function test_an_admin_reads_a_space_only_after_joining_it_in_the_open(): void
    {
        $admin = $this->person('Boss', 'super_admin');
        $ann   = $this->person('Ann', 'pos_clerk');
        $space = $this->channel('Buying', 'space', $ann);
        $this->say($space, $ann, 'Supplier terms are confidential');

        Sanctum::actingAs($admin);
        $base = "/api/v1/admin/channels/{$space->id}";

        $this->getJson("$base/messages")->assertStatus(404);
        $this->postJson("$base/members", ['user_id' => $admin->id])->assertOk();
        $bodies = array_column($this->getJson("$base/messages")->assertOk()->json('messages'), 'body');

        $this->assertContains('Supplier terms are confidential', $bodies);
        $this->assertContains('Boss joined this space as an administrator.', $bodies);
    }

    public function test_a_direct_message_is_closed_to_admin_and_super_admin_alike(): void
    {
        $ann = $this->person('Ann', 'pos_clerk');
        $ben = $this->person('Ben', 'tailor');
        $dm  = $this->channel('', 'dm', $ann, $ben);
        $this->say($dm, $ann, 'Between the two of us');

        foreach (['admin', 'super_admin'] as $role) {
            $boss = $this->person('Boss', $role);
            Sanctum::actingAs($boss);
            $base = "/api/v1/admin/channels/{$dm->id}";

            $this->getJson($base)->assertStatus(404);
            $this->getJson("$base/messages")->assertStatus(404);
            $this->postJson("$base/members", ['user_id' => $boss->id])->assertStatus(404);
            $this->deleteJson("$base/members/{$ben->id}")->assertStatus(404);
            $this->assertSame([], $this->getJson('/api/v1/admin/channels/search?q=between')->json('hits'));
        }
        $this->assertSame(2, DB::table('channel_members')->where('channel_id', $dm->id)->count());
    }

    public function test_a_record_thread_is_not_an_admins_to_open_from_outside(): void
    {
        $admin  = $this->person('Boss', 'admin');
        $ann    = $this->person('Ann', 'pos_clerk');
        $thread = $this->channel('Order thread', 'space', $ann);
        $thread->forceFill(['context_type' => 'order', 'context_id' => 77])->save();

        Sanctum::actingAs($admin);
        $this->postJson("/api/v1/admin/channels/{$thread->id}/members", ['user_id' => $admin->id])->assertStatus(404);
        $this->deleteJson("/api/v1/admin/channels/{$thread->id}/members/{$ann->id}")->assertStatus(404);
    }

    public function test_a_member_still_adds_and_leaves_as_before(): void
    {
        $ann   = $this->person('Ann', 'pos_clerk');
        $ben   = $this->person('Ben', 'tailor');
        $space = $this->channel('Buying', 'space', $ann);
        DB::table('channel_members')->where('channel_id', $space->id)->where('user_id', $ann->id)->update(['role' => 'admin']);

        Sanctum::actingAs($ann);
        $this->postJson("/api/v1/admin/channels/{$space->id}/members", ['user_id' => $ben->id])->assertOk();
        $this->assertTrue(ChannelMessage::where('channel_id', $space->id)->where('body', 'Ben was added to this space.')->exists());

        Sanctum::actingAs($ben);
        $this->deleteJson("/api/v1/admin/channels/{$space->id}/members/{$ben->id}")->assertOk();
        $this->getJson("/api/v1/admin/channels/{$space->id}/messages")->assertStatus(404);
    }
}
