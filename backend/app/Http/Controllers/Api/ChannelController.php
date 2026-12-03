<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Channel;
use App\Models\ChannelMessage;
use App\Models\User;
use App\Events\ChannelMessageSent;
use App\Events\ChannelReactionUpdated;
use App\Events\ChannelReadUpdated;
use App\Services\ChannelPosting;
use App\Services\ContextChannels;
use App\Services\NotificationService;
use App\Services\IntelligenceService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;

/**
 * ChannelController - Phase 3 DMs and Spaces.
 *
 * Routes (all under /api/v1/admin/channels):
 *
 *   GET    /channels                         list my channels with unread counts
 *   POST   /channels                         create a space
 *   GET    /channels/{id}                    channel detail + members
 *   PATCH  /channels/{id}                    update space name/description
 *   DELETE /channels/{id}                    archive a space (admin only)
 *   POST   /channels/dm                      open or find a DM with a user
 *   POST   /channels/{id}/members            add member to space
 *   DELETE /channels/{id}/members/{userId}   remove member from space
 *   GET    /channels/{id}/messages           paginated message history
 *   POST   /channels/{id}/messages           send a message
 *   PATCH  /channels/{id}/messages/{msgId}   edit own message (10 min window)
 *   DELETE /channels/{id}/messages/{msgId}   soft-delete own message
 *   POST   /channels/{id}/messages/{msgId}/react  add/remove reaction
 *   POST   /channels/{id}/read              mark channel as read
 */
class ChannelController extends Controller
{
    // ── GET /channels ─────────────────────────────────────────────────────────

    public function index(Request $request)
    {
        $user = $request->user();

        $channels = Channel::whereHas('members', fn ($q) => $q->where('user_id', $user->id))
            ->with([
                'members:id,first_name,last_name',
                'lastMessage.user:id,first_name,last_name',
            ])
            ->orderByDesc('last_activity_at')
            ->get();

        // An order thread is listed only while its order is visible to you:
        // the row carries the last message's text, so a membership that
        // outlived the work it was for must not keep showing it.
        $visibleOrders = ContextChannels::visibleProductionOrderIds(
            $user,
            $channels->where('context_type', 'production_order')->pluck('context_id')->filter()->map(fn ($id) => (int) $id)->all(),
        );

        $channels = $channels
            ->reject(fn ($channel) => $channel->context_type === 'production_order'
                && ! in_array((int) $channel->context_id, $visibleOrders, true))
            ->filter(function ($channel) use ($user) {
                // Only order/production-order context channels can be
                // dismissed — DMs and manually-created Spaces are unaffected,
                // since "stale order chat cleanup" is specifically about the
                // auto-created context threads that accumulate over time.
                if ($channel->context_type === null) {
                    return true;
                }

                $dismissedAt = DB::table('channel_members')
                    ->where('channel_id', $channel->id)
                    ->where('user_id', $user->id)
                    ->value('dismissed_at');

                if (!$dismissedAt) {
                    return true;
                }

                // A dismissal auto-clears once a new message has landed after
                // it — this is the "until a new message is sent" behaviour.
                // last_activity_at is bumped by sendMessage() on every new
                // message, so comparing the two timestamps is sufficient;
                // no write is needed anywhere on the send path for this.
                $lastActivity = $channel->last_activity_at;
                return $lastActivity && $lastActivity->gt($dismissedAt);
            })
            ->map(function ($channel) use ($user) {
                $unread = $channel->unreadCountFor($user->id);
                $data   = $this->formatChannel($channel, $user->id);
                $data['unread_count'] = $unread;
                return $data;
            })
            ->values();

        return response()->json(['channels' => $channels]);
    }

    // ── GET /channels/search?q= — message text across your conversations ────
    //
    // The chat list's search box (WhatsApp Business direction, 23 Oct 2026).
    // Names are matched on the client from the list it already has; this is
    // the part only the server can answer: which of MY conversations contain
    // these words. One row per channel, newest match first, with the matching
    // message as a snippet. Membership is the only gate, as for messages().
    public function search(Request $request)
    {
        $v = $request->validate(['q' => 'required|string|min:2|max:80']);
        $user = $request->user();
        $needle = '%' . mb_strtolower(trim($v['q'])) . '%';

        $memberChannelIds = DB::table('channel_members')->where('user_id', $user->id)->pluck('channel_id');

        $rows = ChannelMessage::query()
            ->whereIn('channel_id', $memberChannelIds)
            ->where('type', 'text')
            ->whereRaw('LOWER(body) LIKE ?', [$needle])
            ->orderByDesc('id')
            ->limit(400)
            ->get(['id', 'channel_id', 'body', 'created_at']);

        $hits = [];
        foreach ($rows as $m) {
            if (isset($hits[$m->channel_id])) {
                $hits[$m->channel_id]['count']++;
                continue;
            }
            $snippet = preg_replace('/@\[([^\]]+)\]\(user:\d+\)/', '@$1', $m->body);
            $snippet = preg_replace('/#\[([^\]]+)\]\(entity:[^)]+\)/', '#$1', $snippet);
            $snippet = trim(preg_replace('/\s+/', ' ', (string) $snippet));
            $hits[$m->channel_id] = [
                'channel_id' => $m->channel_id,
                'message_id' => $m->id,
                'snippet'    => mb_substr($snippet, 0, 140),
                'created_at' => $m->created_at?->toISOString(),
                'count'      => 1,
            ];
        }

        return response()->json(['hits' => array_values($hits)]);
    }

    // ── POST /channels - create a Space ──────────────────────────────────────

    // ── GET /channels/spaces/all — every space, for admin and super admin ────
    //
    // The owner's rule (2026-12-03): staff see only the conversations they
    // are in; admin and super admin can see WHICH spaces exist and who is in
    // them, and put people in or take them out. Names and members only — no
    // message text, no preview, no unread count. Direct messages and record
    // threads are never listed. Anyone else gets the same answer as a page
    // that is not there.
    public function allSpaces(Request $request)
    {
        $user = $request->user();
        abort_unless($this->isSystemAdmin($user), 404, self::NOT_FOUND);

        $spaces = Channel::query()
            ->where('type', '!=', 'dm')
            ->whereNull('context_type')
            ->with(['members:id,first_name,last_name', 'creator:id,first_name,last_name'])
            ->orderBy('name')
            ->get()
            ->map(fn (Channel $c) => [
                'id'               => $c->id,
                'type'             => $c->type,
                'name'             => $c->name,
                'description'      => $c->description,
                'created_by'       => $c->creator ? trim("{$c->creator->first_name} {$c->creator->last_name}") : null,
                'last_activity_at' => $c->last_activity_at?->toIso8601String(),
                'is_member'        => $c->members->contains('id', $user->id),
                'members'          => $c->members->map(fn ($u) => [
                    'id'       => $u->id,
                    'name'     => trim("{$u->first_name} {$u->last_name}"),
                    'initials' => strtoupper(substr($u->first_name, 0, 1) . substr($u->last_name, 0, 1)),
                    'role'     => $u->pivot->role ?? 'member',
                ])->values(),
            ])
            ->values();

        return response()->json(['spaces' => $spaces]);
    }

    public function store(Request $request)
    {
        $validated = $request->validate([
            'name'        => 'required|string|max:80',
            'description' => 'nullable|string|max:500',
            'is_private'  => 'sometimes|boolean',
            'member_ids'  => 'sometimes|array',
            'member_ids.*'=> 'integer|exists:users,id',
        ]);

        $slug = Str::slug($validated['name']) . '-' . Str::random(4);

        $channel = Channel::create([
            'type'        => 'space',
            'name'        => $validated['name'],
            'description' => $validated['description'] ?? null,
            'slug'        => $slug,
            'is_private'  => $validated['is_private'] ?? false,
            'created_by'  => $request->user()->id,
        ]);

        // Creator is always an admin of the space
        $members = [$request->user()->id => ['role' => 'admin']];
        foreach ($validated['member_ids'] ?? [] as $uid) {
            if ($uid !== $request->user()->id) {
                $members[$uid] = ['role' => 'member'];
            }
        }
        $channel->members()->attach($members);

        // Post a system message
        $this->postSystemMessage($channel->id, "{$request->user()->first_name} created this space.");

        $channel->load('members:id,first_name,last_name');

        return response()->json(['channel' => $this->formatChannel($channel, $request->user()->id)], 201);
    }

    // ── GET /channels/{id} ────────────────────────────────────────────────────

    public function show(Request $request, $id)
    {
        $channel = $this->findAccessible($id, $request->user()->id);
        $channel->load('members:id,first_name,last_name', 'creator:id,first_name,last_name');
        return response()->json(['channel' => $this->formatChannel($channel, $request->user()->id, true)]);
    }

    // ── PATCH /channels/{id} ─────────────────────────────────────────────────

    public function update(Request $request, $id)
    {
        $channel = $this->findAccessible($id, $request->user()->id);
        $this->requireChannelAdmin($channel, $request->user()->id);

        $validated = $request->validate([
            'name'        => 'sometimes|string|max:80',
            'description' => 'sometimes|nullable|string|max:500',
            'is_private'  => 'sometimes|boolean',
        ]);

        $channel->update($validated);
        return response()->json(['channel' => $this->formatChannel($channel->fresh(), $request->user()->id)]);
    }

    // ── DELETE /channels/{id} ─────────────────────────────────────────────────

    public function destroy(Request $request, $id)
    {
        $channel = $this->findAccessible($id, $request->user()->id);
        $this->requireChannelAdmin($channel, $request->user()->id);

        $channel->delete();
        return response()->json(['message' => 'Space archived.']);
    }

    // ── POST /channels/dm ─────────────────────────────────────────────────────

    public function openDm(Request $request)
    {
        $validated = $request->validate([
            'user_id' => 'required|integer|exists:users,id',
        ]);

        if ($validated['user_id'] === $request->user()->id) {
            return response()->json(['message' => 'Cannot open a DM with yourself.'], 422);
        }

        $channel = Channel::findOrCreateDm($request->user()->id, $validated['user_id']);
        $channel->load('members:id,first_name,last_name');

        return response()->json(['channel' => $this->formatChannel($channel, $request->user()->id)]);
    }

    // ── POST /channels/{id}/members ───────────────────────────────────────────

    public function addMember(Request $request, $id)
    {
        $channel = $this->findManageable($id, $request->user());
        $this->requireChannelAdmin($channel, $request->user()->id);

        $validated = $request->validate([
            'user_id' => 'required|integer|exists:users,id',
            'role'    => 'sometimes|in:member,admin',
        ]);

        if ($channel->type === 'dm') {
            return response()->json(['message' => 'Cannot add members to a DM.'], 422);
        }

        $newMember = User::findOrFail($validated['user_id']);
        if (! ContextChannels::mayAddMember($newMember, $channel)) {
            return response()->json([
                'message' => "{$newMember->first_name} cannot see this order, so cannot join its thread.",
            ], 422);
        }

        $channel->members()->syncWithoutDetaching([
            $validated['user_id'] => ['role' => $validated['role'] ?? 'member'],
        ]);

        // An admin acting from outside the space is named, so its members can
        // see who changed it (and who let themselves in).
        $actor     = $request->user();
        $fromInside = $actor->id === (int) $validated['user_id'] ? false : DB::table('channel_members')
            ->where('channel_id', $channel->id)->where('user_id', $actor->id)->exists();
        $newUser = User::find($validated['user_id']);
        $this->postSystemMessage($channel->id, match (true) {
            $actor->id === $newUser->id => "{$newUser->first_name} joined this space as an administrator.",
            $fromInside                 => "{$newUser->first_name} was added to this space.",
            default                     => "{$newUser->first_name} was added to this space by {$actor->first_name}.",
        });

        return response()->json(['message' => 'Member added.']);
    }

    // ── DELETE /channels/{id}/members/{userId} ────────────────────────────────

    public function removeMember(Request $request, $id, $userId)
    {
        $channel = $this->findManageable($id, $request->user());

        // Can remove yourself, or channel admin can remove others
        if ((int) $userId !== $request->user()->id) {
            $this->requireChannelAdmin($channel, $request->user()->id);
        }

        $channel->members()->detach($userId);

        $removedUser = User::find($userId);
        $name = $removedUser ? $removedUser->first_name : 'A member';
        $this->postSystemMessage($channel->id, "{$name} left this space.");

        return response()->json(['message' => 'Member removed.']);
    }

    // ── GET /channels/{id}/messages ───────────────────────────────────────────

    public function messages(Request $request, $id)
    {
        $this->findAccessible($id, $request->user()->id);

        $perPage = min((int) ($request->get('per_page', 50)), 100);
        $before  = $request->get('before'); // cursor - message ID for pagination

        $query = ChannelMessage::with('user:id,first_name,last_name', 'replyTo.user:id,first_name,last_name')
            ->where('channel_id', $id)
            ->when($before, fn ($q) => $q->where('id', '<', $before))
            ->orderByDesc('created_at')
            ->limit($perPage);

        $messages = $query->get()->reverse()->values()->map(fn ($m) => $this->formatMessage($m));

        // Every member's read pointer, for WhatsApp-style ticks. One row per
        // member — a message is read by a member exactly when their pointer is
        // ≥ its id, so the client derives per-message state from this alone.
        // And each member's latest message here: a member has RESPONDED to a
        // message exactly when they posted after it (per-recipient tracking
        // of @mentions, owner 2026-11-02).
        $lastPosted = ChannelMessage::where('channel_id', $id)->whereNotNull('user_id')
            ->groupBy('user_id')->selectRaw('user_id, MAX(id) AS id')->pluck('id', 'user_id');
        $reads = DB::table('channel_members')
            ->join('users', 'users.id', '=', 'channel_members.user_id')
            ->where('channel_members.channel_id', $id)
            ->get([
                'users.id as user_id', 'users.first_name', 'users.last_name',
                'channel_members.last_read_message_id',
            ])
            ->map(fn ($r) => [
                'user_id'                => (int) $r->user_id,
                'name'                   => trim("{$r->first_name} {$r->last_name}"),
                'last_read_message_id'   => $r->last_read_message_id ? (int) $r->last_read_message_id : null,
                'last_posted_message_id' => isset($lastPosted[$r->user_id]) ? (int) $lastPosted[$r->user_id] : null,
            ]);

        return response()->json([
            'messages'   => $messages,
            'has_more'   => $messages->count() === $perPage,
            'oldest_id'  => $messages->first() ? $messages->first()['id'] : null,
            'reads'      => $reads,
        ]);
    }

    // ── POST /channels/{id}/messages ─────────────────────────────────────────

    public function sendMessage(Request $request, $id)
    {
        $channel = $this->findAccessible($id, $request->user()->id);

        $validated = $request->validate([
            'body'        => 'required|string|max:10000',
            'reply_to_id' => 'sometimes|nullable|integer|exists:channel_messages,id',
        ]);

        $message = ChannelPosting::post(
            $channel,
            $request->user(),
            $validated['body'],
            $validated['reply_to_id'] ?? null,
        );

        // Replying answers the thread: what came before is read, and a reply
        // answers everything waiting on you (MessageAttention), so the
        // notice clears on every tab and device.
        if (! $this->advanceRead((int) $channel->id, $request->user()->id)) {
            \App\Events\MessageAttentionChanged::send($request->user()->id, (int) $channel->id, 'replied');
        }

        return response()->json(['message' => $this->formatMessage($message)], 201);
    }

    // ── POST /channels/{id}/messages/{msgId}/forward ─────────────────────────
    //
    // WhatsApp's forward (Business direction, 23 Oct 2026): the message is
    // posted again in a conversation you both belong to, headed with where it
    // came from, through the same ChannelPosting path as any message — so
    // mentions, order tags, broadcasts and notifications all behave.
    public function forward(Request $request, $channelId, $msgId)
    {
        $user   = $request->user();
        $source = $this->findAccessible($channelId, $user->id);
        $message = ChannelMessage::where('channel_id', $source->id)->findOrFail($msgId);
        if ($message->type !== 'text') {
            return response()->json(['message' => 'Only messages can be forwarded.'], 422);
        }

        $v = $request->validate(['to_channel_id' => 'required|integer|exists:channels,id']);
        if ((int) $v['to_channel_id'] === (int) $source->id) {
            return response()->json(['message' => 'That is the conversation it is already in.'], 422);
        }
        $target = $this->findAccessible($v['to_channel_id'], $user->id);

        $from = $source->type === 'dm' ? 'a direct message' : $source->name;
        $body = "↪ Forwarded from {$from}\n" . $message->body;

        $posted = ChannelPosting::post($target, $user, $body, null);

        return response()->json(['message' => $this->formatMessage($posted), 'channel_id' => $target->id], 201);
    }

    // ── PATCH /channels/{id}/messages/{msgId} ────────────────────────────────

    public function editMessage(Request $request, $channelId, $msgId)
    {
        $this->findAccessible($channelId, $request->user()->id);
        $message = ChannelMessage::findOrFail($msgId);

        if ($message->user_id !== $request->user()->id) {
            return response()->json(['message' => 'You can only edit your own messages.'], 403);
        }
        // No time limit on editing your OWN message. This is an internal
        // operations hub: instructions to the floor ("the cope has not passed
        // QC") stay actionable for days, and a correction hours later is worth
        // more than an enforced typo. The (edited) marker keeps it honest, and
        // delete has never been time-limited either.

        $validated = $request->validate(['body' => 'required|string|max:10000']);

        $message->update([
            'body'            => $validated['body'],
            'mentions'        => ChannelMessage::parseMentions($validated['body']),
            'linked_entities' => ChannelMessage::parseLinkedEntities($validated['body']) ?: null,
            'edited_at'       => now(),
        ]);

        return response()->json(['message' => $this->formatMessage($message->fresh()->load('user:id,first_name,last_name'))]);
    }

    // ── DELETE /channels/{id}/messages/{msgId} ────────────────────────────────

    public function deleteMessage(Request $request, $channelId, $msgId)
    {
        $this->findAccessible($channelId, $request->user()->id);
        $message = ChannelMessage::findOrFail($msgId);

        $isAdmin = $request->user()->hasRole(['admin', 'super_admin']);
        if ($message->user_id !== $request->user()->id && !$isAdmin) {
            return response()->json(['message' => 'You cannot delete this message.'], 403);
        }

        $message->delete();
        return response()->json(['message' => 'Message deleted.']);
    }

    // ── POST /channels/{id}/messages/{msgId}/react ────────────────────────────

    public function react(Request $request, $channelId, $msgId)
    {
        $this->findAccessible($channelId, $request->user()->id);
        $message = ChannelMessage::findOrFail($msgId);

        $validated = $request->validate(['emoji' => 'required|string|max:8']);

        $reactions = $message->reactions ?? [];
        $emoji     = $validated['emoji'];
        $userId    = $request->user()->id;

        if (!isset($reactions[$emoji])) {
            $reactions[$emoji] = [];
        }

        $idx = array_search($userId, $reactions[$emoji]);
        if ($idx !== false) {
            array_splice($reactions[$emoji], $idx, 1); // toggle off
            if (empty($reactions[$emoji])) unset($reactions[$emoji]);
        } else {
            $reactions[$emoji][] = $userId;             // toggle on
        }

        $message->update(['reactions' => $reactions]);

        // Broadcast to all channel members so every open tab updates in real-time.
        // Wrapped in try/catch — if Reverb is unreachable the DB write already
        // succeeded and the reactor sees the change via optimistic update anyway.
        try {
            broadcast(new ChannelReactionUpdated($message));
        } catch (\Exception $e) {
            \Illuminate\Support\Facades\Log::warning('Reverb reaction broadcast failed: ' . $e->getMessage());
        }

        return response()->json([
            'message_id' => $message->id,
            'reactions'  => $reactions,
        ]);
    }

    // ── POST /channels/{id}/read ──────────────────────────────────────────────

    public function markRead(Request $request, $id)
    {
        $this->findAccessible($id, $request->user()->id);

        $this->advanceRead((int) $id, $request->user()->id);

        return response()->json(['message' => 'Marked as read.']);
    }

    /**
     * Move a member's read pointer to the newest message, never backwards.
     * Returns whether it moved. Shared by markRead, a reply and "handled".
     */
    private function advanceRead(int $id, int $userId, ?int $upTo = null): bool
    {
        $lastMessageId = ChannelMessage::where('channel_id', $id)
            ->when($upTo, fn ($q, $mid) => $q->where('id', '<=', $mid))
            ->orderByDesc('id')
            ->value('id');

        // Guarded UPDATE: only rows where the pointer actually moves forward.
        // The affected-row count then doubles as the "did anything change?"
        // signal, so reopening an already-read thread broadcasts nothing and
        // a stale client can never drag another device's pointer backwards.
        $advanced = $lastMessageId !== null && DB::table('channel_members')
            ->where('channel_id', $id)
            ->where('user_id', $userId)
            ->where(fn ($q) => $q
                ->whereNull('last_read_message_id')
                ->orWhere('last_read_message_id', '<', $lastMessageId))
            ->update(['last_read_message_id' => $lastMessageId]) > 0;

        if ($advanced) {
            // Live tick flip for everyone with the thread open. Same guard as
            // the message broadcast: Reverb being down must not fail the read.
            try {
                broadcast(new ChannelReadUpdated($id, $userId, (int) $lastMessageId));
            } catch (\Exception $e) {
                \Illuminate\Support\Facades\Log::warning('Reverb read broadcast failed: ' . $e->getMessage());
            }
            // The reader's other tabs and devices drop the notice too.
            \App\Events\MessageAttentionChanged::send($userId, $id, 'read');
        }

        return $advanced;
    }

    // ── GET /channels/attention ───────────────────────────────────────────────
    //
    // What in my conversations still needs me: unread, the floating notices,
    // and the messages waiting on my reply (App\Services\Comms\MessageAttention).
    // Asked again by every tab on load, on reconnect and on attention.changed,
    // so a notice survives a reload and clears everywhere at once.
    public function attention(Request $request)
    {
        return response()->json(\App\Services\Comms\MessageAttention::forUser($request->user()));
    }

    // ── POST /channels/{id}/notice-dismiss ────────────────────────────────────
    //
    // Hides the floating notice up to a message. NOT a read: the messages stay
    // unread and keep their badge. A newer message brings the notice back.
    public function dismissNotice(Request $request, $id)
    {
        $this->findAccessible($id, $request->user()->id);
        $validated = $request->validate(['message_id' => 'sometimes|nullable|integer']);

        $upTo = $this->dismissNoticeUpTo((int) $id, $request->user()->id, $validated['message_id'] ?? null);

        return response()->json(['dismissed_up_to' => $upTo ?: null]);
    }

    private function dismissNoticeUpTo(int $id, int $userId, ?int $messageId): int
    {
        $upTo = (int) ChannelMessage::where('channel_id', $id)
            ->when($messageId, fn ($q, $mid) => $q->where('id', '<=', $mid))
            ->max('id');

        $moved = $upTo > 0 && DB::table('channel_members')
            ->where('channel_id', $id)->where('user_id', $userId)
            ->where(fn ($q) => $q->whereNull('notice_dismissed_message_id')->orWhere('notice_dismissed_message_id', '<', $upTo))
            ->update(['notice_dismissed_message_id' => $upTo]) > 0;

        if ($moved) {
            \App\Events\MessageAttentionChanged::send($userId, $id, 'dismissed');
        }

        return $upTo;
    }

    // ── POST /channels/{id}/acknowledge ───────────────────────────────────────
    //
    // "Handled": the messages waiting on me here need no reply. Reads them too
    // (you cannot have handled what you have not read). A newer message that
    // asks something of me is pending again.
    public function acknowledge(Request $request, $id)
    {
        $this->findAccessible($id, $request->user()->id);

        $upTo = $this->acknowledgeUpTo((int) $id, $request->user()->id, null);

        return response()->json(['acknowledged_up_to' => $upTo ?: null]);
    }

    /** Handled through $messageId (or the newest), and read that far. */
    private function acknowledgeUpTo(int $id, int $userId, ?int $messageId): int
    {
        $upTo = (int) ChannelMessage::where('channel_id', $id)
            ->when($messageId, fn ($q, $mid) => $q->where('id', '<=', $mid))
            ->max('id');
        if ($upTo > 0) {
            DB::table('channel_members')
                ->where('channel_id', $id)->where('user_id', $userId)
                ->where(fn ($q) => $q->whereNull('acknowledged_message_id')->orWhere('acknowledged_message_id', '<', $upTo))
                ->update(['acknowledged_message_id' => $upTo]);
        }
        $this->advanceRead($id, $userId, $messageId);
        \App\Events\MessageAttentionChanged::send($userId, $id, 'acknowledged');

        return $upTo;
    }

    // ── POST /push-actions/channels/{id}/{action} (signed, no session) ────────
    //
    // The buttons on a message banner outside the hub (owner, 2026-11-04): the
    // banner shows over WhatsApp Web or a document, and Acknowledge / ✕ act
    // without opening the hub. The service worker holds no login, so each
    // banner carries links signed for ONE person, ONE conversation and ONE
    // message, valid 24 hours (App\Services\Comms\PushActions). They act only
    // up to that message: anything newer is not handled unseen.
    public function pushAction(Request $request, int $id, string $action)
    {
        $userId    = (int) $request->query('user');
        $messageId = (int) $request->query('message');
        $user      = User::find($userId);
        abort_if(!$user || $user->status !== 'active' || $messageId < 1, 403, 'This link no longer works.');
        $this->findAccessible($id, $userId);
        abort_unless(ChannelMessage::where('channel_id', $id)->where('id', $messageId)->exists(), 404);

        $upTo = $action === 'acknowledge'
            ? $this->acknowledgeUpTo($id, $userId, $messageId)
            : $this->dismissNoticeUpTo($id, $userId, $messageId);

        return response()->json(['ok' => true, 'up_to' => $upTo ?: null]);
    }

    // ── POST /channels/{id}/dismiss ───────────────────────────────────────────
    //
    // Hides an order/production-order thread from the current user's sidebar
    // until a new message arrives. Per-user only — does not affect other
    // members, and does not delete or archive anything (compare with
    // destroy() above, which is an admin-only hard-archive of a whole Space).

    public function dismiss(Request $request, $id)
    {
        $channel = $this->findAccessible($id, $request->user()->id);

        if ($channel->context_type === null) {
            return response()->json([
                'message' => 'Only order threads can be dismissed. DMs and Spaces stay in your sidebar.',
            ], 422);
        }

        DB::table('channel_members')
            ->where('channel_id', $channel->id)
            ->where('user_id', $request->user()->id)
            ->update(['dismissed_at' => now()]);

        return response()->json(['message' => 'Thread dismissed.']);
    }

    // ── POST /channels/{id}/undismiss ─────────────────────────────────────────
    //
    // Manual "Undo" — restores a thread immediately, without waiting for a
    // new message. Safe to call even if the thread was never dismissed, or
    // has already auto-cleared (just a harmless no-op update either way).

    public function undismiss(Request $request, $id)
    {
        $channel = $this->findAccessible($id, $request->user()->id);

        DB::table('channel_members')
            ->where('channel_id', $channel->id)
            ->where('user_id', $request->user()->id)
            ->update(['dismissed_at' => null]);

        return response()->json(['message' => 'Thread restored.']);
    }


    // ── POST /channels/attachments ────────────────────────────────────────────────

    // Media + docs staff share in chat. Whitelisted by EXTENSION (not server MIME)
    // because phone uploads — iPhone .mov/.heic, Android .3gp voice notes — are
    // frequently mislabelled by finfo, which would wrongly reject legitimate media.
    // SVG is deliberately absent: it is a script container wearing an image
    // extension, and rendering one inline executes it in this app's origin.
    // (Legacy .svg files already stored now come back as opaque downloads —
    // SignedFiles::stream serves unknown extensions as attachments.)
    private const ATTACHMENT_IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp'];
    private const ATTACHMENT_VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', '3gp', '3gpp', 'avi', 'mkv'];
    private const ATTACHMENT_AUDIO_EXT = ['mp3', 'm4a', 'wav', 'aac', 'ogg', 'oga', 'opus', 'amr', 'flac', 'weba'];
    private const ATTACHMENT_DOC_EXT   = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'txt', 'csv'];

    public function uploadAttachment(Request $request)
    {
        // 100 MB ceiling covers short phone clips; larger recordings should be
        // trimmed or shared as a link.
        $request->validate([
            'file' => ['required', 'file', 'max:102400'],
        ]);

        $file = $request->file('file');
        $ext  = strtolower($file->getClientOriginalExtension());

        $kind = in_array($ext, self::ATTACHMENT_IMAGE_EXT) ? 'image'
              : (in_array($ext, self::ATTACHMENT_VIDEO_EXT) ? 'video'
              : (in_array($ext, self::ATTACHMENT_AUDIO_EXT) ? 'audio'
              : (in_array($ext, self::ATTACHMENT_DOC_EXT) ? 'file' : null)));

        if ($kind === null) {
            return response()->json([
                'message' => 'That file type can\'t be shared here. Allowed: images, video, audio, and documents.',
            ], 422);
        }

        $filename = Str::uuid() . '.' . $ext;
        $path     = 'channel-attachments/' . now()->format('Y/m') . '/' . $filename;

        Storage::disk('local')->put($path, file_get_contents($file->getRealPath()));

        // Until the message carrying it is sent, the uploader is the only
        // person who may open it (serveAttachment) — the composer previews it.
        \Illuminate\Support\Facades\Cache::put(self::uploaderKey($path), $request->user()->id, now()->addDay());

        return response()->json([
            'path'      => $path,
            'name'      => $file->getClientOriginalName(),
            'size'      => $file->getSize(),
            'mime_type' => $file->getMimeType(),
            'kind'      => $kind,
            'is_image'  => $kind === 'image',
            // secure_url so the browser never blocks the attachment as mixed
            // content on the https app (url() can emit http:// behind the proxy).
            'url'       => secure_url('/api/v1/admin/channels/attachments/serve?path=' . urlencode($path)),
        ], 201);
    }

    // ── GET /channels/attachments/serve?path= ─────────────────────────────────────

    public function serveAttachment(Request $request)
    {
        $path = $request->get('path', '');

        // A prefix check alone let "channel-attachments/../payment-proofs/…"
        // through: the storage layer resolves ".." inside the disk, so any staff
        // member could read payment proofs, shipment papers and archived exports
        // by name. The path must name a file inside channel-attachments and
        // nothing else — no "..", no backslashes, no control characters.
        if (!is_string($path) || !preg_match('#^channel-attachments/[A-Za-z0-9._\-/]+$#', $path)
            || preg_match('#(^|/)\.\.?(/|$)#', $path) || str_contains($path, '//')) {
            return response()->json(['message' => 'Access denied.'], 403);
        }

        // The file belongs to the conversation it was posted in (4D): only a
        // member of a channel holding a message that carries it — or its
        // uploader, before sending — gets a link. Any staff member with the
        // path used to get the bytes. 404, so a guessed path says nothing.
        if (!$this->mayOpenAttachment($path, (int) $request->user()->id)
            || !Storage::disk('local')->exists($path)) {
            return response()->json(['message' => 'File not found.'], 404);
        }

        // A signed link valid ≤5 minutes, not the bytes (App\Support\SignedFiles).
        return \App\Support\SignedFiles::issue($request, 'files.channel-attachment', ['path' => $path], basename($path));
    }

    private static function uploaderKey(string $path): string
    {
        return 'channel-attachment-uploader:' . sha1($path);
    }

    private function mayOpenAttachment(string $path, int $userId): bool
    {
        if ((int) \Illuminate\Support\Facades\Cache::get(self::uploaderKey($path)) === $userId) {
            return true;
        }

        // Files are stored under a fresh UUID name, so the name alone finds
        // the message(s) whose body links it (raw or url-encoded path).
        $needle = str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], basename($path));

        return DB::table('channel_messages as m')
            ->join('channel_members as cm', function ($j) use ($userId) {
                $j->on('cm.channel_id', '=', 'm.channel_id')->where('cm.user_id', '=', $userId);
            })
            ->whereNull('m.deleted_at')
            ->where('m.body', 'like', '%' . $needle . '%')
            ->exists();
    }

    // ── POST /channels/context ────────────────────────────────────────────────
    //
    // Find or create a context-scoped channel for a given entity.
    // Auto-joins the requesting user as a member.
    // Returns the channel in the same format as GET /channels/{id}.

    public function findOrCreateContext(Request $request)
    {
        $validated = $request->validate([
            'context_type' => 'required|in:production_order,order',
            'context_id'   => 'required|integer|min:1',
        ]);

        $user = $request->user();
        $type = $validated['context_type'];
        $id   = (int) $validated['context_id'];

        // Opening a record's thread joins it, so the caller must be able to
        // open the record itself. 404, not 403: same answer as the record's
        // own route, so the id's existence is not disclosed either.
        if (! ContextChannels::mayJoin($user, $type, $id)) {
            return response()->json(['message' => 'Not found.'], 404);
        }

        // Build a rich name and description so the sidebar item has enough context
        // without the user having to open the channel.
        $name        = '';
        $description = null;

        if ($type === 'production_order') {
            $po   = \App\Models\ProductionOrder::with(['product.translations' => fn($q) => $q->where('language_code', 'en')])
                        ->find($id);
            $num  = $po?->order_number ?? $id;
            $name = 'PRD · ' . $num;

            // Subtitle: product name · status · due date
            $productName = $po?->product?->translations?->first()?->name ?? null;
            $status      = $po ? ucfirst(str_replace('_', ' ', $po->status)) : null;
            $due         = $po?->due_date ? \Carbon\Carbon::parse($po->due_date)->format('d M Y') : null;

            $parts = array_filter([$productName, $status, $due ? "Due {$due}" : null]);
            $description = $parts ? implode(' · ', $parts) : null;

        } elseif ($type === 'order') {
            $order = \App\Models\Order::find($id);
            $num   = $order?->order_number ?? $id;
            $name  = 'Order · ' . $num;

            // Subtitle: customer name · status · total
            $customer = $order
                ? trim(($order->customer_first_name ?? '') . ' ' . ($order->customer_last_name ?? ''))
                : null;
            $status = $order ? ucfirst(str_replace('_', ' ', $order->status)) : null;
            $total  = $order ? ($order->currency_code ?? 'KES') . ' ' . number_format($order->total_amount, 0) : null;

            $parts = array_filter([$customer ?: null, $status, $total]);
            $description = $parts ? implode(' · ', $parts) : null;

        } else {
            $name = ucfirst(str_replace('_', ' ', $type)) . ' · ' . $id;
        }

        // Channel::findOrCreateContext is SELECT-first and handles concurrent
        // creation via UniqueConstraintViolationException — no outer DB::transaction()
        // needed. The transaction wrapper was causing PostgreSQL 25P02 ("current
        // transaction is aborted") because a failed INSERT inside a transaction
        // taints the entire block, making the subsequent SELECT also fail.
        $channel = Channel::findOrCreateContext($type, $id, $name, $user->id);

        // syncWithoutDetaching is idempotent — safe even if user is already a member.
        $channel->members()->syncWithoutDetaching([
            $user->id => ['role' => 'member'],
        ]);

        // Update description whenever it changes (e.g. status progresses after
        // the channel was first created) so the sidebar subtitle stays current.
        if ($description !== null && $channel->description !== $description) {
            $channel->update(['description' => $description]);
        }

        $channel->load('members:id,first_name,last_name');

        return response()->json(['channel' => $this->formatChannel($channel, $user->id)]);
    }

    // ── Private helpers ───────────────────────────────────────────────────────

    /**
     * What a conversation answers to someone it is not open to: exactly what a
     * conversation that was never created answers (owner, 2026-12-03). A
     * "you are not a member" reply confirmed the space existed.
     */
    public const NOT_FOUND = 'Conversation not found.';

    private function findAccessible(int|string $id, int $userId): Channel
    {
        $channel = Channel::find($id);

        $isMember = $channel && DB::table('channel_members')
            ->where('channel_id', $channel->id)
            ->where('user_id', $userId)
            ->exists();

        if (!$isMember) {
            abort(404, self::NOT_FOUND);
        }

        // A record's thread is open only while the record is (ContextChannels).
        // Membership granted before that rule, or kept after a task moved to
        // someone else, does not outlive the visibility it stood for.
        if ($channel->context_type === 'production_order') {
            $user = User::find($userId);
            if (! $user || ! ContextChannels::mayUse($user, $channel)) {
                abort(403, 'You no longer have access to this order.');
            }
        }

        return $channel;
    }

    /** Admin and super admin: the two roles that oversee every space. */
    private function isSystemAdmin(?User $user): bool
    {
        return $user?->hasRole(['admin', 'super_admin']) ?? false;
    }

    /**
     * A space whose MEMBERSHIP this person may change. A member goes through
     * the ordinary door. Admin and super admin may also manage the members of
     * a space they are not in — spaces only: never a direct message, never a
     * record's thread (its membership follows the record, ContextChannels).
     * It opens nothing to read: to read a space they add themselves, which
     * posts "… was added to this space" where every member sees it.
     */
    private function findManageable(int|string $id, User $user): Channel
    {
        $channel = Channel::find($id);

        if ($channel && $this->isOverseeable($channel) && $this->isSystemAdmin($user)) {
            return $channel;
        }

        return $this->findAccessible($id, $user->id);
    }

    private function isOverseeable(Channel $channel): bool
    {
        return $channel->type !== 'dm' && $channel->context_type === null;
    }

    private function requireChannelAdmin(Channel $channel, int $userId): void
    {
        $role = DB::table('channel_members')
            ->where('channel_id', $channel->id)
            ->where('user_id', $userId)
            ->value('role');

        // System admins can always manage channels
        $isSystemAdmin = $this->isSystemAdmin(User::find($userId));

        if ($role !== 'admin' && !$isSystemAdmin) {
            abort(403, 'Only channel admins can perform this action.');
        }
    }

    private function postSystemMessage(int $channelId, string $body): void
    {
        ChannelMessage::create([
            'channel_id' => $channelId,
            'user_id'    => null,
            'type'       => 'system',
            'body'       => $body,
        ]);
    }


    // ── GET /channels/entity-search ──────────────────────────────────────────
    //
    // Searches orders and production orders by query string.
    // Used by the # entity picker in the message composer.
    //
    // Query params:
    //   q      - search string (order number, product name, customer name)
    //   types  - array of entity types to include: order, production_order
    //            defaults to both when omitted
    //
    // Returns up to 8 results per type, merged and sorted by relevance.
    // A type is silently omitted from the results (not an error) if the
    // caller lacks the matching module permission - orders.view for
    // 'order', production.view for 'production_order' - so this endpoint
    // never exposes more than the user could already see elsewhere.

    public function entitySearch(Request $request)
    {
        $q     = trim($request->get('q', ''));
        $types = $request->get('types', ['order', 'production_order', 'eod_report']);
        if (is_string($types)) $types = explode(',', $types);

        $user    = $request->user();
        $results = [];

        // ── Sales orders ─────────────────────────────────────────────────────
        // Was reachable by any authenticated staff member regardless of
        // orders.view - with an empty query it listed the most recent
        // orders (customer names, totals, status) to anyone composing a
        // message. Gated the same way entity-previews next to this
        // endpoint already is: you can only search/browse what you'd
        // otherwise have visibility into.
        if (in_array('order', $types) && $user->can('orders.view')) {
            $query = \App\Models\Order::select('id', 'order_number', 'status', 'customer_first_name', 'customer_last_name', 'total_amount', 'currency_code')
                ->limit(8);

            if ($q !== '') {
                $query->where(function ($w) use ($q) {
                    $w->where('order_number', 'ILIKE', "%{$q}%")
                      ->orWhere('customer_first_name', 'ILIKE', "%{$q}%")
                      ->orWhere('customer_last_name',  'ILIKE', "%{$q}%");
                });
            } else {
                $query->orderByDesc('created_at');
            }

            foreach ($query->get() as $order) {
                $results[] = [
                    'type'     => 'order',
                    'id'       => $order->id,
                    'label'    => '#' . $order->order_number,
                    'subtitle' => trim("{$order->customer_first_name} {$order->customer_last_name}"),
                    'status'   => $order->status,
                    'meta'     => $order->currency_code . ' ' . number_format($order->total_amount, 2),
                    'url'      => '/sales/orders/' . $order->id,
                ];
            }
        }

        // ── Production orders ─────────────────────────────────────────────────
        // Same scoping - production.view required, same reasoning as above.
        if (in_array('production_order', $types) && $user->can('production.view')) {
            // visibleTo: production.view alone is every tailor; a tailor tags
            // the jobs they are on, not the whole floor (same rule as the
            // production list and the entity-preview chips).
            $query = \App\Models\ProductionOrder::visibleTo($user)->with([
                    'product.translations' => fn ($q) => $q->where('language_code', 'en')->select('product_id', 'name'),
                ])
                ->select('id', 'order_number', 'status', 'priority', 'product_id', 'quantity')
                ->limit(8);

            if ($q !== '') {
                $query->where(function ($w) use ($q) {
                    $w->where('order_number', 'ILIKE', "%{$q}%")
                      ->orWhereHas('product.translations', fn ($qt) =>
                          $qt->where('name', 'ILIKE', "%{$q}%")
                      );
                });
            } else {
                $query->orderByDesc('created_at');
            }

            foreach ($query->get() as $po) {
                $productName = $po->product?->translations?->first()?->name ?? 'Product';
                $results[] = [
                    'type'     => 'production_order',
                    'id'       => $po->id,
                    'label'    => '#' . $po->order_number,
                    'subtitle' => $productName,
                    'status'   => $po->status,
                    'meta'     => "Qty {$po->quantity} · {$po->priority}",
                    'url'      => '/production/orders/' . $po->id,
                ];
            }
        }

        // ── EoD reports ───────────────────────────────────────────────────────
        // So a day's report can be quoted into a channel and discussed where
        // people already are, instead of only on a page nobody visits. Gated on
        // pos.eod_review, matching the report endpoints themselves — you can only
        // tag what you could already open.
        if (in_array('eod_report', $types) && $user->can('pos.eod_review')) {
            $query = \Illuminate\Support\Facades\DB::table('cash_register_eod_reports as r')
                ->join('users as u',   'u.id', '=', 'r.user_id')
                ->join('outlets as o', 'o.id', '=', 'r.outlet_id')
                ->select([
                    'r.id', 'r.report_date', 'r.acknowledged_at', 'o.name as outlet_name',
                    \Illuminate\Support\Facades\DB::raw("TRIM(CONCAT(COALESCE(u.first_name,''), ' ', COALESCE(u.last_name,''))) as user_name"),
                ])
                ->limit(8);

            if ($q !== '') {
                $query->where(function ($w) use ($q) {
                    $w->where('u.first_name', 'ILIKE', "%{$q}%")
                      ->orWhere('u.last_name', 'ILIKE', "%{$q}%")
                      ->orWhere('o.name', 'ILIKE', "%{$q}%")
                      // Typing a date fragment is the natural way to reach for a
                      // day's report ("15 Jul" / "2026-07-15").
                      ->orWhere(\Illuminate\Support\Facades\DB::raw('r.report_date::text'), 'ILIKE', "%{$q}%");
                });
            }
            $query->orderByDesc('r.report_date');

            foreach ($query->get() as $r) {
                $first = explode(' ', trim($r->user_name))[0] ?: 'report';
                $results[] = [
                    'type'     => 'eod_report',
                    'id'       => $r->id,
                    'label'    => '#EOD-' . date('dMy', strtotime($r->report_date)) . '-' . $first,
                    'subtitle' => trim($r->user_name) . ' · ' . $r->outlet_name,
                    'status'   => $r->acknowledged_at ? 'read' : 'unread',
                    'meta'     => date('D, d M Y', strtotime($r->report_date)),
                    'url'      => '/pos/eod-reports?report=' . $r->id,
                ];
            }
        }

        return response()->json(['results' => $results]);
    }

    /**
     * GET /channels/audiences (attendance.view_team, People C2) — message by
     * work status: who is clocked in now and who is on today's published
     * roster, in the caller's outlets (every outlet with outlets.all_access).
     * The caller picks one and the console opens a space with those people.
     */
    public function audiences(Request $request)
    {
        $user = $request->user();
        $outletIds = $user->can('outlets.all_access') ? null : DB::table('outlet_user')->where('user_id', $user->id)->pluck('outlet_id');
        $present = fn ($users) => $users->filter(fn ($u) => $u->id !== $user->id && $u->status === 'active')
            ->map(fn ($u) => ['id' => $u->id, 'name' => trim("{$u->first_name} {$u->last_name}")])->unique('id')->values();

        $in = \App\Models\TimeEntry::with('user:id,first_name,last_name,status')->active()
            ->when($outletIds !== null, fn ($q) => $q->whereIn('outlet_id', $outletIds))->get()->pluck('user')->filter();
        $roster = \App\Models\Shift::with('user:id,first_name,last_name,status')->published()->whereNotNull('user_id')->where('date', today()->toDateString())
            ->when($outletIds !== null, fn ($q) => $q->whereIn('outlet_id', $outletIds))->get()->pluck('user')->filter();

        return response()->json(['audiences' => [
            ['key' => 'clocked_in', 'label' => 'Everyone clocked in now', 'people' => $present($in)],
            ['key' => 'on_roster',  'label' => "Everyone on today's roster", 'people' => $present($roster)],
        ], 'date' => today()->toDateString()]);
    }

    private function formatChannel(Channel $channel, int $currentUserId, bool $withMembers = false): array
    {
        $members = $channel->members ?? collect();

        // For DMs, the "name" is the other person's name
        $displayName = $channel->name;
        if ($channel->type === 'dm') {
            $other = $members->firstWhere('id', '!=', $currentUserId);
            $displayName = $other
                ? trim("{$other->first_name} {$other->last_name}")
                : 'Direct Message';
        }

        $lastMsg = $channel->lastMessage;
        $lastUser = $lastMsg?->user;

        // Plain-text preview for sidebar: strip markdown tokens before truncating
        $previewBody = null;
        if ($lastMsg) {
            $previewBody = $lastMsg->body;
            $previewBody = preg_replace('/!\[([^\]]*)\]\([^)]+\)/', '$1', $previewBody); // images
            $previewBody = preg_replace('/\[📎\s*([^\]]+)\]\([^)]+\)/', '$1', $previewBody); // files
            $previewBody = preg_replace('/\[([^\]]+)\]\([^)]+\)/', '$1', $previewBody);      // any link
            $previewBody = preg_replace('/@\[([^\]]+)\]\(user:\d+\)/', '@$1', $previewBody); // mentions
            $previewBody = trim(preg_replace('/\s+/', ' ', $previewBody));
            $previewBody = mb_substr($previewBody, 0, 100);
        }

        $myPivot = $members->firstWhere('id', $currentUserId);

        return [
            'id'             => $channel->id,
            'type'           => $channel->type,
            'name'           => $displayName,
            'description'    => $channel->description,
            'slug'           => $channel->slug,
            'is_private'     => $channel->is_private,
            'context_type'   => $channel->context_type,
            'context_id'     => $channel->context_id,
            // Null when not dismissed, or once a new message has auto-cleared
            // a prior dismissal (index() already excludes those entirely, but
            // this is also returned by show()/dismiss()/undismiss() directly,
            // so the frontend has a single source of truth without
            // re-deriving it). $members is currently always loaded with
            // 'id,first_name,last_name' selects, but pivot attributes are
            // always included by Eloquent regardless of the parent model's
            // own column selection, so ->pivot->dismissed_at is available here.
            'dismissed_at'   => $myPivot?->pivot?->dismissed_at
                ? \Illuminate\Support\Carbon::parse($myPivot->pivot->dismissed_at)->toIso8601String()
                : null,
            'last_activity_at' => $channel->last_activity_at?->toIso8601String(),
            'last_message'   => $lastMsg ? [
                'id'         => $lastMsg->id,
                'body'       => $previewBody,
                'user_name'  => $lastUser ? trim("{$lastUser->first_name} {$lastUser->last_name}") : null,
                'created_at' => $lastMsg->created_at->toIso8601String(),
            ] : null,
            'members'        => $withMembers ? $members->map(fn ($u) => [
                'id'       => $u->id,
                'name'     => trim("{$u->first_name} {$u->last_name}"),
                'initials' => strtoupper(substr($u->first_name, 0, 1) . substr($u->last_name, 0, 1)),
                'role'     => $u->pivot->role ?? 'member',
            ])->values() : $members->count(),
        ];
    }

    private function formatMessage(ChannelMessage $message): array
    {
        $user  = $message->user;
        $reply = $message->replyTo;

        return [
            'id'          => $message->id,
            'channel_id'  => $message->channel_id,
            'reply_to_id' => $message->reply_to_id,
            'reply_to'    => $reply ? [
                'id'        => $reply->id,
                'body'      => mb_substr($reply->body, 0, 80),
                'user_name' => $reply->user ? trim("{$reply->user->first_name} {$reply->user->last_name}") : null,
            ] : null,
            'type'        => $message->type,
            'body'        => $message->body,
            'mentions'        => $message->mentions,
            'linked_entities'  => $message->linked_entities ?? [],
            'entity_previews'  => !empty($message->linked_entities)
                ? IntelligenceService::entityChipPreviews($message->linked_entities)
                : [],
            'attachments'      => $message->attachments,
            'reactions'        => $message->reactions,
            'edited_at'   => $message->edited_at?->toIso8601String(),
            'created_at'  => $message->created_at->toIso8601String(),
            'user'        => $user ? [
                'id'       => $user->id,
                'name'     => trim("{$user->first_name} {$user->last_name}"),
                'initials' => strtoupper(substr($user->first_name, 0, 1) . substr($user->last_name, 0, 1)),
            ] : null,
        ];
    }
}