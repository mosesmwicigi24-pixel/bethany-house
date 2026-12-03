import { get, post, patch, del } from "@/api/client";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ChannelType = "dm" | "space" | "announcement";

export interface ChannelUser {
    id:       number;
    name:     string;
    initials: string;
    role?:    "member" | "admin";
}

export interface LastMessage {
    id:         number;
    body:       string;
    user_name:  string | null;
    created_at: string;
}

export interface Channel {
    id:               number;
    type:             ChannelType;
    name:             string;
    description?:     string | null;
    slug?:            string | null;
    is_private:       boolean;
    context_type?:    "production_order" | "order" | null;
    context_id?:      number | null;
    last_activity_at: string | null;
    last_message?:    LastMessage | null;
    members:          ChannelUser[] | number;
    unread_count?:    number;
    /**
     * Set when the current user has dismissed this thread from their own
     * sidebar (order/production-order threads only). Null once a new
     * message arrives after dismissal, or after calling undismiss().
     * list() already excludes dismissed channels entirely - this field is
     * mainly useful for get()/dismiss()/undismiss() response handling.
     */
    dismissed_at?:    string | null;
}

// Entity tag embedded in a message via the # trigger
export interface LinkedEntity {
    type:     "order" | "production_order" | "eod_report";
    id:       number;
    label:    string;    // e.g. "#ORD-1234"
}

// Entity search result from GET /channels/entity-search
export interface EntitySearchResult {
    type:     "order" | "production_order" | "eod_report";
    id:       number;
    label:    string;    // e.g. "#ORD-1234"
    subtitle: string;    // customer name or product name
    status:   string;
    meta:     string;    // amount or qty
    url:      string;    // deep-link for navigation on tap
}

// Rich preview data for entity chips — populated by IntelligenceService::entityChipPreviews()
export interface EntityPreview {
    type:        "order" | "production_order";
    id:          number;
    label:       string;
    status:      string;
    badge:       { label: string; color: string };
    meta:        string;
    subtitle:    string;
    url:         string;
    payment_status?: string;
    created_at?:     string;
    due_date?:   string;
    priority?:   string;
    is_overdue?: boolean;
}

export type AssistAction = "summarise" | "translate" | "draft" | "replies";
export interface AssistRequest {
    action: AssistAction;
    text?: string;
    language?: "en" | "sw";
    audience?: "customer" | "team";
}

export interface ChannelMessage {
    id:              number;
    channel_id:      number;
    reply_to_id:     number | null;
    reply_to?:       { id: number; body: string; user_name: string | null } | null;
    type:            "text" | "system";
    body:            string;
    mentions:        number[];
    linked_entities: LinkedEntity[];
    entity_previews: Record<string, EntityPreview>;
    attachments:     unknown[];
    reactions:       Record<string, number[]>;
    edited_at:       string | null;
    created_at:      string;
    user:            ChannelUser | null;
}

export interface ChannelAttachment {
    path:      string;
    name:      string;
    size:      number;
    mime_type: string;
    is_image:  boolean;
    url:       string;
}

/**
 * One member's read pointer. A message is read by this member exactly when
 * last_read_message_id ≥ the message id — per-message ticks derive from this
 * one integer, and the read.updated broadcast advances it live.
 */
export interface ChannelRead {
    user_id:              number;
    name:                 string;
    last_read_message_id: number | null;
    /** This member's latest message here: they RESPONDED to a message exactly when this is greater than its id. */
    last_posted_message_id?: number | null;
}

/**
 * What in my conversations still needs me (GET /channels/attention) — the
 * server's answer, rebuilt from three per-member pointers, so a notice
 * survives a reload and clears on every tab and device at once.
 */
export type AttentionLevel = "waiting" | "warn" | "escalated";
export interface AttentionNotice {
    message_id:  number;
    body:        string;
    mentions_me: boolean;
    created_at:  string;
    /** Messages behind this notice (it shows the newest). */
    count:       number;
    user:        { id: number; name: string; initials: string } | null;
}
export interface AttentionChannel {
    channel_id:    number;
    type:          ChannelType;
    name:          string | null;
    context_type:  string | null;
    muted:         boolean;
    unread_count:  number;
    /** Messages waiting on MY reply: every message in a DM, an @mention elsewhere. */
    pending_count: number;
    pending_since: string | null;
    level:         AttentionLevel | null;
    notice:        AttentionNotice | null;
}
export interface Attention {
    channels:    AttentionChannel[];
    totals:      { unread: number; pending: number; warn: number; escalated: number; notices: number };
    thresholds:  { warn_minutes: number; escalate_minutes: number };
    server_time: string;
}

// ─── API ──────────────────────────────────────────────────────────────────────

/** One conversation that contains the words you searched for (GET /channels/search). */
export interface SearchHit {
    channel_id: number;
    message_id: number;
    /** The newest matching message, tokens flattened, up to 140 chars. */
    snippet:    string;
    created_at: string | null;
    /** How many messages in that conversation match. */
    count:      number;
}

/** A saved message inserted with `/` (GET /channels/quick-replies). Body may hold {order}, {customer}, {name}. */
export interface QuickReply {
    id:         number;
    title:      string;
    body:       string;
    created_by: number | null;
    updated_at: string;
}

export const quickRepliesApi = {
    list:   () => get<{ quick_replies: QuickReply[] }>("/v1/admin/channels/quick-replies"),
    create: (p: { title: string; body: string }) => post<{ quick_reply: QuickReply }>("/v1/admin/channels/quick-replies", p),
    update: (id: number, p: { title: string; body: string }) => patch<{ quick_reply: QuickReply }>(`/v1/admin/channels/quick-replies/${id}`, p),
    remove: (id: number) => del<{ message: string }>(`/v1/admin/channels/quick-replies/${id}`),
};

/** One row of the admin's "All spaces" view. */
export interface SpaceOverview {
    id:               number;
    type:             string;
    name:             string;
    description:      string | null;
    created_by:       string | null;
    last_activity_at: string | null;
    is_member:        boolean;
    members:          { id: number; name: string; initials: string; role: string }[];
}

export const channelApi = {
    /** List all my channels. */
    list: () =>
        get<{ channels: Channel[] }>("/v1/admin/channels"),

    /** Post a message again in another conversation you belong to, headed with where it came from. */
    forward: (channelId: number, messageId: number, toChannelId: number) =>
        post<{ message: ChannelMessage; channel_id: number }>(`/v1/admin/channels/${channelId}/messages/${messageId}/forward`, { to_channel_id: toChannelId }),

    /** Message text across my conversations — the chat list's search box. */
    search: (q: string) =>
        get<{ hits: SearchHit[] }>("/v1/admin/channels/search", { params: { q } }),

    /**
     * Every space with its members — admin and super admin only (the server
     * answers 404 to anyone else). Names and members, never message text.
     */
    allSpaces: () =>
        get<{ spaces: SpaceOverview[] }>("/v1/admin/channels/spaces/all"),

    /** Create a new Space. */
    create: (payload: {
        name:        string;
        description?: string;
        is_private?:  boolean;
        member_ids?:  number[];
    }) => post<{ channel: Channel }>("/v1/admin/channels", payload),

    /** Get channel detail with members list. */
    get: (id: number) =>
        get<{ channel: Channel }>(`/v1/admin/channels/${id}`),

    /** Update a Space name/description/privacy. */
    update: (id: number, payload: { name?: string; description?: string; is_private?: boolean }) =>
        patch<{ channel: Channel }>(`/v1/admin/channels/${id}`, payload),

    /** Archive a Space. */
    delete: (id: number) =>
        del<{ message: string }>(`/v1/admin/channels/${id}`),

    /** Open or find a DM with a user. */
    openDm: (userId: number) =>
        post<{ channel: Channel }>("/v1/admin/channels/dm", { user_id: userId }),

    /** Add a member to a Space. */
    addMember: (channelId: number, userId: number, role?: "member" | "admin") =>
        post<{ message: string }>(`/v1/admin/channels/${channelId}/members`, { user_id: userId, role }),

    /** Remove a member from a Space. */
    removeMember: (channelId: number, userId: number) =>
        del<{ message: string }>(`/v1/admin/channels/${channelId}/members/${userId}`),

    /** Paginated message history. Includes every member's read pointer. */
    messages: (channelId: number, before?: number) =>
        get<{ messages: ChannelMessage[]; has_more: boolean; oldest_id: number | null; reads?: ChannelRead[] }>(
            `/v1/admin/channels/${channelId}/messages`,
            { params: { per_page: 50, ...(before ? { before } : {}) } }
        ),

    /**
     * The Assist rail (owner's redesign, 22 Oct 2026): summarise the thread,
     * translate the draft, draft a message to the customer or the team, or
     * get three replies to pick from. Members only; the server answers 503
     * `assist_not_configured` when no model key is set and 422
     * `assist_unavailable` with a sentence to show when it cannot answer.
     */
    assist: (channelId: number, payload: AssistRequest) =>
        post<{ action: AssistAction; text: string; options?: string[] }>(`/v1/admin/channels/${channelId}/assist`, payload),

    /** Send a message. */
    send: (channelId: number, payload: { body: string; reply_to_id?: number | null }) =>
        post<{ message: ChannelMessage }>(`/v1/admin/channels/${channelId}/messages`, payload),

    /** Edit a message. */
    edit: (channelId: number, msgId: number, body: string) =>
        patch<{ message: ChannelMessage }>(`/v1/admin/channels/${channelId}/messages/${msgId}`, { body }),

    /** Delete a message. */
    deleteMessage: (channelId: number, msgId: number) =>
        del<{ message: string }>(`/v1/admin/channels/${channelId}/messages/${msgId}`),

    /** Toggle a reaction. */
    react: (channelId: number, msgId: number, emoji: string) =>
        post<{ reactions: Record<string, number[]> }>(
            `/v1/admin/channels/${channelId}/messages/${msgId}/react`,
            { emoji }
        ),

    /** Upload a file attachment, returns metadata + serve URL. */
    uploadAttachment: (file: File) => {
        const form = new FormData();
        form.append("file", file);
        return import("@/api/client").then(({ tokenStorage }) => {
            const token = tokenStorage.get();
            const apiUrl = (import.meta as any).env?.VITE_API_URL ?? "http://localhost:8000";
            const base = apiUrl.replace(/\/api$/, ""); // strip trailing /api if present
            return fetch(`${base}/api/v1/admin/channels/attachments`, {
                method: "POST",
                headers: token ? { Authorization: `Bearer ${token}` } : {},
                body: form,
            }).then(async r => {
                if (!r.ok) {
                    const err = await r.text();
                    throw new Error(`Upload failed: ${r.status} ${err}`);
                }
                return r.json() as Promise<ChannelAttachment>;
            });
        });
    },

    /** Mark channel as fully read. */
    markRead: (channelId: number) =>
        post<{ message: string }>(`/v1/admin/channels/${channelId}/read`, {}),

    /** What still needs me: unread, floating notices, waiting on my reply. */
    attention: () =>
        get<Attention>("/v1/admin/channels/attention"),

    /** Hide the floating notice up to a message. NOT a read — the message stays unread. */
    dismissNotice: (channelId: number, messageId?: number) =>
        post<{ dismissed_up_to: number | null }>(`/v1/admin/channels/${channelId}/notice-dismiss`, messageId ? { message_id: messageId } : {}),

    /** "Handled": what waits on me here needs no reply. Also reads it. */
    acknowledge: (channelId: number) =>
        post<{ acknowledged_up_to: number | null }>(`/v1/admin/channels/${channelId}/acknowledge`, {}),

    /**
     * Dismiss an order/production-order thread from my own sidebar. Per-user
     * only - other members still see it normally. Automatically reappears
     * the moment a new message lands in the channel; can also be reversed
     * immediately via undismiss() below.
     */
    dismiss: (channelId: number) =>
        post<{ message: string }>(`/v1/admin/channels/${channelId}/dismiss`, {}),

    /** Manually restore a dismissed thread before any new message arrives. */
    undismiss: (channelId: number) =>
        post<{ message: string }>(`/v1/admin/channels/${channelId}/undismiss`, {}),

    /** Find or create a context channel for a specific entity (e.g. production order). */
    findOrCreateContext: (contextType: "production_order" | "order", contextId: number) =>
        post<{ channel: Channel }>("/v1/admin/channels/context", {
            context_type: contextType,
            context_id:   contextId,
        }),

    /**
     * Search orders + production orders for # entity tagging.
     * q: search string  (matches order number, customer name, product name)
     * types: filter to specific entity types (defaults to all)
     */
    entitySearch: (q: string, types?: Array<"order" | "production_order">) =>
        get<{ results: EntitySearchResult[] }>("/v1/admin/channels/entity-search", {
            params: { q, ...(types ? { types } : {}) },
        }),
};