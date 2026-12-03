/**
 * CommsHub - Phase 3 DMs, Spaces, User Directory.
 *
 * New in this version:
 *   - User directory panel - browse all staff, click to open DM
 *   - New Space modal - private/public toggle + member picker at creation
 *   - Space settings panel - rename, toggle private, add/remove members, archive
 *   - @mention autocomplete (type @)
 *   - Private spaces show lock icon; public spaces show #
 *   - Channel header shows member count + settings cog for space admins
 */

import { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { MessageAlertButtons, BannersPrompt } from "@/components/comms/MessagePopout";
import { useVisualViewport } from "@/lib/useVisualViewport";
import { AssistSheet } from "@/components/comms/AssistRail";
import { useParams, useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { clsx } from "clsx";
import { get, tokenStorage } from "@/api/client";
import { channelApi, quickRepliesApi, type QuickReply, type Channel, type ChannelMessage, type ChannelUser, type ChannelAttachment, type ChannelRead, type LinkedEntity, type EntitySearchResult, type EntityPreview } from "@/api/channels";
import { audiencesApi, type Audience } from "@/api/people-c2";
import { EntityChipWithPreview, ENTITY_CHIP } from "@/components/comms/EntityChipWithPreview";
import { commentApi, type MentionUser } from "@/api/comments";
import { useAuthStore } from "@/store/auth.store";
import { usePermissions } from "@/hooks/usePermissions";
import { avatarGradient, initialsOf } from "@/lib/commsAvatar";
import { useToastStore } from "@/store/toast.store";
import { useAttention, useActiveChannel, refreshAttention, announceAttention, waited } from "@/lib/commsAttention";
import type { AttentionChannel } from "@/api/channels";
import { subscribeToChannel, subscribeToReaction, subscribeToRead, joinPresenceChannel, whisperTyping, getEcho, leaveEchoChannels } from "@/lib/echo";

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Strip markdown syntax for plain-text previews (sidebar, reply snippets)
function stripMarkdown(body: string): string {
    return body
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1 📎")   // images  → "filename 📎"
        .replace(/\[📎 ([^\]]+)\]\([^)]+\)/g, "$1 📎")  // files   → "filename 📎"
        .replace(/@\[([^\]]+)\]\(user:\d+\)/g, "@$1")   // mentions → "@Name"
        .replace(/#\[([^\]]+)\]\(entity:[^)]+\)/g, "$1") // entity tags → "#ORD-1234"
        .replace(/\s+/g, " ")
        .trim();
}

/** Exact wall-clock time inside every bubble, as WhatsApp does it. */
function fmtClock(iso: string) {
    return new Date(iso).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" });
}

/** "Today" / "Yesterday" beat a date every time for the two days people actually read. */
function dateLabel(iso: string) {
    const d     = new Date(iso);
    const today = new Date();
    const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days  = Math.round((start(today) - start(d)) / 86_400_000);
    if (days === 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days < 7)   return d.toLocaleDateString("en-KE", { weekday: "long" });
    return d.toLocaleDateString("en-KE", { weekday: "long", day: "2-digit", month: "long" });
}

function groupByDate(messages: ChannelMessage[]) {
    const groups: Record<string, ChannelMessage[]> = {};
    for (const m of messages) {
        const date = dateLabel(m.created_at);
        if (!groups[date]) groups[date] = [];
        groups[date].push(m);
    }
    return Object.entries(groups).map(([date, messages]) => ({ date, messages }));
}

/**
 * Consecutive messages from one author within this window collapse into a single
 * avatar + name header. Five minutes is the usual chat convention: long enough to
 * absorb a burst of typing, short enough that a genuine pause re-introduces the
 * header and re-anchors who is speaking.
 */
const GROUP_WINDOW_MS = 5 * 60_000;

function isContinuation(msg: ChannelMessage, prev?: ChannelMessage) {
    if (!prev) return false;
    if (msg.type === "system" || prev.type === "system") return false;
    if (!msg.user || !prev.user || msg.user.id !== prev.user.id) return false;
    if (msg.reply_to) return false; // a reply opens a new thought — always show its header
    return new Date(msg.created_at).getTime() - new Date(prev.created_at).getTime() < GROUP_WINDOW_MS;
}

/**
 * Solid tile colours seeded by the name, so one person keeps one colour in every
 * session — colour is a faster handle than initials when scanning a busy channel.
 * Every entry is a token from this app's own theme (tailwind.config.js): the brand
 * amber leads, backed by the slate neutrals and the semantic hues. Nothing here is
 * an off-palette Tailwind default.
 */
const AVATAR_COLORS = [
    "bg-brand-500",   // #d98a2a — the brand amber, first so it dominates
    "bg-surface-700", // #364152 — slate
    "bg-info",        // #2563eb
    "bg-success",     // #16a34a
    "bg-brand-700",   // #9f561c — deep rust
    "bg-surface-500", // #697586
];

function avatarColor(name?: string) {
    if (!name) return AVATAR_COLORS[0];
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = (Math.imul(hash, 31) + name.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function Avatar({ name, initials, size = "sm" }: { name?: string; initials: string; size?: "xs" | "sm" | "md" }) {
    const sz = size === "xs" ? "w-5 h-5 text-2xs" : size === "md" ? "w-9 h-9 text-sm" : "w-7 h-7 text-2xs";
    return (
        <div className={clsx(
            // Solid fill + white text — a 15% tint reads as washed-out at this size.
            "rounded-full flex items-center justify-center shrink-0 font-bold tracking-tight select-none text-white",
            avatarColor(name), sz,
        )} title={name}>
            {initials}
        </div>
    );
}

// ─── Rich text helpers ────────────────────────────────────────────────────────

// Convert simple markdown subset to JSX: **bold**, *italic*, `code`, bullet lists
function renderInlineMarkdown(text: string, isOwn: boolean, keyPrefix: string): React.ReactNode[] {
    // Process line by line so we can handle bullet lists
    const lines = text.split("\n");
    const result: React.ReactNode[] = [];
    let listItems: string[] = [];

    const flushList = (k: string) => {
        if (!listItems.length) return;
        result.push(
            <ul key={`${k}-ul`} className="list-disc list-inside space-y-0.5 my-1">
                {listItems.map((li, j) => (
                    <li key={j} className="text-sm leading-relaxed">{renderInlineSpan(li, isOwn, `${k}-li${j}`)}</li>
                ))}
            </ul>
        );
        listItems = [];
    };

    lines.forEach((line, li) => {
        const bullet = line.match(/^(\s*[-*•]|\s*\d+\.)\s+(.*)$/);
        if (bullet) {
            listItems.push(bullet[2]);
            return;
        }
        flushList(`${keyPrefix}-${li}`);
        // Blank line → spacer
        if (line.trim() === "") {
            if (li > 0 && li < lines.length - 1) result.push(<br key={`${keyPrefix}-br${li}`} />);
            return;
        }
        // Heading: ## or #
        const heading = line.match(/^(#{1,3})\s+(.+)$/);
        if (heading) {
            const Tag = heading[1].length === 1 ? "p" : "p";
            const cls = heading[1].length === 1
                ? "font-bold text-base mt-1"
                : heading[1].length === 2 ? "font-bold text-sm mt-1" : "font-semibold text-xs mt-0.5";
            result.push(<p key={`${keyPrefix}-h${li}`} className={cls}>{renderInlineSpan(heading[2], isOwn, `${keyPrefix}-h${li}`)}</p>);
            return;
        }
        // Blockquote: > text
        const bq = line.match(/^>\s*(.*)$/);
        if (bq) {
            result.push(
                <div key={`${keyPrefix}-bq${li}`}
                    className={clsx("border-l-2 pl-2 my-0.5 italic text-sm",
                        isOwn ? "border-brand-300 text-surface-600" : "border-surface-300 text-surface-500")}>
                    {bq[1]}
                </div>
            );
            return;
        }
        // Normal line
        result.push(
            <span key={`${keyPrefix}-t${li}`}>
                {renderInlineSpan(line, isOwn, `${keyPrefix}-t${li}`)}
                {li < lines.length - 1 && <br />}
            </span>
        );
    });
    flushList(`${keyPrefix}-end`);
    return result;
}

function renderInlineSpan(text: string, isOwn: boolean, keyPrefix: string): React.ReactNode {
    // Split on **bold**, *italic*, `code`
    const parts = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g);
    return (
        <>
            {parts.map((p, i) => {
                if (p.startsWith("**") && p.endsWith("**"))
                    return <strong key={`${keyPrefix}-b${i}`}>{p.slice(2, -2)}</strong>;
                if (p.startsWith("*") && p.endsWith("*"))
                    return <em key={`${keyPrefix}-em${i}`}>{p.slice(1, -1)}</em>;
                if (p.startsWith("`") && p.endsWith("`"))
                    return <code key={`${keyPrefix}-c${i}`}
                        className={clsx("px-1 py-0.5 rounded text-xs font-mono",
                            isOwn ? "bg-white/70 text-surface-700" : "bg-surface-100 text-surface-700")}>{p.slice(1, -1)}</code>;
                return <span key={`${keyPrefix}-s${i}`}>{p}</span>;
            })}
        </>
    );
}

// Parse a message body into { textParts, attachments } so we can render them separately
type ParsedBody = {
    textContent: string;    // body stripped of attachment tokens
    images: Array<{ name: string; url: string }>;
    files:  Array<{ name: string; url: string }>;
};

function parseBody(body: string): ParsedBody {
    const images: ParsedBody["images"] = [];
    const files:  ParsedBody["files"]  = [];
    let text = body;

    // Extract image tokens
    text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, name, url) => {
        images.push({ name, url });
        return "";
    });
    // Extract file tokens (with or without 📎 prefix)
    text = text.replace(/\[📎\s*([^\]]+)\]\(([^)]+)\)/g, (_, name, url) => {
        files.push({ name, url });
        return "";
    });
    text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, name, url) => {
        // Don't strip @mention-style links - those are handled separately
        if (!url.startsWith("http")) return `[${name}](${url})`;
        files.push({ name, url });
        return "";
    });

    // Strip entity tag tokens - #[#ORD-1234](entity:order:1234)
    // These are rendered as EntityChip components via linkedEntities prop,
    // so the raw token must be removed from the text content of the bubble.
    text = text.replace(/#\[([^\]]+)\]\(entity:[^)]+\)/g, "");

    return { textContent: text.trim(), images, files };
}



// ─── File type helpers ────────────────────────────────────────────────────────

/** A file picked into the composer, tracked from selection to uploaded. */
interface PendingUpload {
    key: string;
    file: File;
    previewUrl: string | null; // local object URL (images only)
    status: "uploading" | "ready" | "failed";
    att?: ChannelAttachment;   // set once the server has it
}

type FileKind = "image" | "video" | "audio" | "pdf" | "text" | "csv" | "word" | "excel" | "other";

function getFileKind(name: string, mime?: string): FileKind {
    const ext = (name.split(".").pop() ?? "").toLowerCase();
    if (/^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(ext)) return "image";
    if (/^(mp4|webm|ogg|mov|avi|mkv)$/.test(ext)) return "video";
    if (/^(mp3|wav|ogg|aac|flac|m4a)$/.test(ext)) return "audio";
    if (ext === "pdf") return "pdf";
    if (/^(txt|md|log|json|xml|yaml|yml|ts|tsx|js|jsx|css|html|sh|py|php|sql)$/.test(ext)) return "text";
    if (/^(csv|tsv)$/.test(ext)) return "csv";
    if (/^(doc|docx|odt|rtf)$/.test(ext)) return "word";
    if (/^(xls|xlsx|ods)$/.test(ext)) return "excel";
    if (mime?.startsWith("image/")) return "image";
    if (mime?.startsWith("video/")) return "video";
    if (mime?.startsWith("audio/")) return "audio";
    return "other";
}

// Colour + icon per kind, used in file cards and composer chips
const KIND_META: Record<FileKind, { label: string; bg: string; text: string; icon: React.ReactNode }> = {
    image:  { label: "Image",       bg: "bg-accent-50",  text: "text-accent-600", icon: <path strokeLinecap="round" strokeLinejoin="round" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"/> },
    video:  { label: "Video",       bg: "bg-accent-50",    text: "text-accent-600",   icon: <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/> },
    audio:  { label: "Audio",       bg: "bg-info-50",     text: "text-info-600",    icon: <path strokeLinecap="round" strokeLinejoin="round" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/> },
    pdf:    { label: "PDF",         bg: "bg-danger-50",     text: "text-danger-600",    icon: <><path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></> },
    text:   { label: "Text",        bg: "bg-surface-50",   text: "text-surface-600",  icon: <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/> },
    csv:    { label: "CSV",         bg: "bg-success-50", text: "text-success-600",icon: <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h18M3 14h18M10 4v16M6 4v16M14 4v16M18 4v16M3 8a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V8z"/> },
    word:   { label: "Word",        bg: "bg-info-50",    text: "text-info-600",   icon: <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/> },
    excel:  { label: "Spreadsheet", bg: "bg-success-50",   text: "text-success-600",  icon: <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h18M3 14h18M10 4v16M6 4v16M14 4v16M18 4v16M3 8a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V8z"/> },
    other:  { label: "File",        bg: "bg-surface-50", text: "text-surface-500",icon: <path strokeLinecap="round" strokeLinejoin="round" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"/> },
};

function FileKindIcon({ kind, className = "w-5 h-5" }: { kind: FileKind; className?: string }) {
    return (
        <svg className={clsx(className, KIND_META[kind].text)} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
            {KIND_META[kind].icon}
        </svg>
    );
}

// ─── Unified preview modal ────────────────────────────────────────────────────

type PreviewModalProps = { src: string; name: string; kind: FileKind; rawUrl: string; onClose: () => void };

function PreviewModal({ src, name, kind, rawUrl, onClose }: PreviewModalProps) {
    const [textContent, setTextContent] = useState<string | null>(null);

    useEffect(() => {
        const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
        document.addEventListener("keydown", handler);
        return () => document.removeEventListener("keydown", handler);
    }, [onClose]);

    // Load text content for text/csv files
    useEffect(() => {
        if (kind !== "text" && kind !== "csv") return;
        fetch(src).then(r => r.text()).then(setTextContent).catch(() => setTextContent("(Could not load file content)"));
    }, [src, kind]);

    const toolbar = (
        <div className="flex items-center justify-between w-full gap-4 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
                <FileKindIcon kind={kind} className="w-4 h-4 shrink-0" />
                <span className="text-white text-sm font-medium truncate">{name}</span>
                <span className="text-white/50 text-xs shrink-0">{KIND_META[kind].label}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
                <a href={src} download={name}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-medium transition-colors">
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/>
                    </svg>
                    Download
                </a>
                <button onClick={onClose}
                    className="w-8 h-8 flex items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors"
                    aria-label="Close">
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                    </svg>
                </button>
            </div>
        </div>
    );

    const renderPreview = () => {
        if (kind === "image") return (
            <img src={src} alt={name} className="max-w-full max-h-[80vh] rounded-xl object-contain shadow-2xl" />
        );
        if (kind === "video") return (
            <video src={src} controls autoPlay className="max-w-full max-h-[78vh] rounded-xl shadow-2xl bg-black" />
        );
        if (kind === "audio") return (
            <div className="bg-white/10 rounded-2xl p-8 flex flex-col items-center gap-5 w-80">
                <div className="w-20 h-20 rounded-full bg-white/10 flex items-center justify-center">
                    <FileKindIcon kind="audio" className="w-9 h-9" />
                </div>
                <p className="text-white text-sm font-medium text-center truncate w-full">{name}</p>
                <audio src={src} controls className="w-full" />
            </div>
        );
        if (kind === "pdf") return (
            <iframe src={src} title={name}
                className="w-[min(860px,90vw)] h-[80vh] rounded-xl shadow-2xl bg-white border-0" />
        );
        if (kind === "text" || kind === "csv") return (
            <div className="w-[min(860px,90vw)] h-[75vh] bg-white rounded-xl shadow-2xl overflow-auto p-5">
                {textContent === null
                    ? <div className="flex items-center justify-center h-full text-surface-400 text-sm">Loading…</div>
                    : <pre className="text-xs text-surface-700 font-mono whitespace-pre-wrap break-all leading-relaxed">{textContent}</pre>
                }
            </div>
        );
        // Word / Excel / other - Google Docs viewer (works for docx, xlsx, etc.)
        const docsUrl = `https://docs.google.com/viewer?url=${encodeURIComponent(rawUrl)}&embedded=true`;
        return (
            <div className="w-[min(860px,90vw)] h-[80vh] flex flex-col gap-2">
                <iframe src={docsUrl} title={name}
                    className="flex-1 rounded-xl shadow-2xl bg-white border-0" />
                <p className="text-white/40 text-xs text-center">
                    Powered by Google Docs Viewer · <a href={src} download={name} className="underline hover:text-white/70">Download instead</a>
                </p>
            </div>
        );
    };

    return (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/85 p-4"
            onClick={onClose}>
            <div className="flex flex-col items-center gap-3 max-w-[95vw] max-h-[95vh]"
                onClick={e => e.stopPropagation()}>
                {toolbar}
                {renderPreview()}
            </div>
        </div>
    );
}

// ─── Auth-fetched file card & image thumb ─────────────────────────────────────

// Central hook: fetch protected file → blob URL, cache in state
function useAuthBlob(url: string, autoFetch = false) {
    const sessionScope = useAuthStore((state) => state.sessionScope);
    const [blobUrl, setBlobUrl] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [error,   setError]   = useState(false);
    const blobOwner = useRef<string | null>(null);
    const fetchOwner = useRef<string | null>(null);

    const fetch_ = async () => {
        const token = tokenStorage.get();
        if (!token) return null;
        if (blobUrl && blobOwner.current === token) return blobUrl;
        if (loading && fetchOwner.current === token) return null;
        fetchOwner.current = token;
        setLoading(true);
        try {
            // The serve URL in the message is the ISSUER (4D): with the staff
            // token it answers a fresh signed link (≤5 min) if this user is in
            // the conversation, and the bytes come from that link. Older
            // http:// URLs are upgraded to https inside fetchSignedFile.
            const { fetchSignedFile } = await import("@/api/signedFiles");
            if (tokenStorage.get() !== token) return null;
            const file = await fetchSignedFile(url, token);
            if (tokenStorage.get() !== token) return null;
            const obj  = URL.createObjectURL(file.blob);
            blobOwner.current = token;
            setBlobUrl(obj);
            setLoading(false);
            return obj;
        } catch {
            if (tokenStorage.get() !== token) return null;
            setError(true);
            setLoading(false);
            return null;
        }
    };

    useEffect(() => {
        setBlobUrl(null);
        blobOwner.current = null;
        fetchOwner.current = null;
        setLoading(false);
        setError(false);
    }, [sessionScope, url]);

    // Auto-fetch on mount (for images - we want them to load immediately)
    useEffect(() => {
        if (autoFetch) fetch_();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [url, sessionScope]);

    useEffect(() => () => { if (blobUrl) URL.revokeObjectURL(blobUrl); }, [blobUrl]);

    const token = tokenStorage.get();
    return { blobUrl: token && blobOwner.current === token ? blobUrl : null,
        loading: !!token && fetchOwner.current === token && loading, error, fetch: fetch_ };
}

// Image attachment - auto-fetches, shows thumbnail, opens full preview on click.
// `grid` makes it fill a square cell (used when several media share a bubble).
function AuthImage({ url, alt, isOwn, grid = false }: { url: string; alt: string; isOwn: boolean; grid?: boolean }) {
    const { blobUrl, loading, error } = useAuthBlob(url, true);
    const [modal, setModal] = useState(false);

    if (error) return <AuthFileLink url={url} name={alt || "image"} isOwn={isOwn} />;
    if (loading || !blobUrl) return (
        <span className={clsx("inline-block rounded-xl bg-surface-100 animate-pulse", grid ? "w-full aspect-square" : "w-48 h-32")} />
    );

    return (
        <>
            <button type="button" onClick={() => setModal(true)}
                className={clsx("block rounded-xl overflow-hidden hover:opacity-90 transition-opacity cursor-zoom-in",
                    grid ? "w-full aspect-square" : "max-w-[260px]")}>
                <img src={blobUrl} alt={alt} className={clsx("object-contain bg-surface-100", grid ? "w-full h-full" : "max-w-full max-h-52")} />
            </button>
            {modal && (
                <PreviewModal src={blobUrl} name={alt || "image"} kind="image"
                    rawUrl={url} onClose={() => setModal(false)} />
            )}
        </>
    );
}

// Video attachment - shows a poster thumbnail (first frame) with a play button;
// clicking plays it INLINE in the lightbox (never opens a new tab).
function AuthVideo({ url, name, isOwn, grid = false }: { url: string; name: string; isOwn: boolean; grid?: boolean }) {
    const { blobUrl, loading, error, fetch: fetchBlob } = useAuthBlob(url, true);
    const [modal, setModal] = useState(false);

    if (error) return <AuthFileLink url={url} name={name} isOwn={isOwn} />;

    return (
        <>
            <button type="button" onClick={() => { if (!blobUrl) fetchBlob(); setModal(true); }}
                className={clsx("relative block rounded-xl overflow-hidden bg-black group",
                    grid ? "w-full aspect-square" : "max-w-[260px] w-64 h-40")}>
                {blobUrl
                    ? <video src={blobUrl} muted preload="metadata" className="w-full h-full object-contain" />
                    : <div className={clsx("w-full bg-surface-900", grid ? "aspect-square" : "h-40", loading && "animate-pulse")} />}
                <span className="absolute inset-0 flex items-center justify-center">
                    <span className="w-11 h-11 rounded-full bg-black/55 group-hover:bg-black/70 flex items-center justify-center transition-colors">
                        <svg className="w-5 h-5 text-white translate-x-0.5" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </span>
                </span>
            </button>
            {modal && blobUrl && (
                <PreviewModal src={blobUrl} name={name} kind="video"
                    rawUrl={url} onClose={() => setModal(false)} />
            )}
        </>
    );
}

// Audio attachment - inline player right in the thread.
function AuthAudio({ url, name, isOwn }: { url: string; name: string; isOwn: boolean }) {
    const { blobUrl, loading, error } = useAuthBlob(url, true);
    if (error) return <AuthFileLink url={url} name={name} isOwn={isOwn} />;
    return (
        <div className="flex items-center gap-2.5 rounded-xl px-3 py-2 bg-surface-50 border border-surface-200 w-64 sm:w-72">
            <div className="w-9 h-9 rounded-lg bg-info-50 flex items-center justify-center shrink-0">
                <FileKindIcon kind="audio" className="w-4.5 h-4.5" />
            </div>
            <div className="flex-1 min-w-0">
                <p className="text-2xs font-semibold truncate text-surface-700 mb-1">{name}</p>
                {blobUrl
                    ? <audio src={blobUrl} controls className="w-full h-8" />
                    : <div className={clsx("h-8 rounded bg-surface-100", loading && "animate-pulse")} />}
            </div>
        </div>
    );
}

// File attachment card - shows kind-coloured card with icon, name, size hint; click to preview/download
function AuthFileLink({ url, name, isOwn }: { url: string; name: string; isOwn: boolean }) {
    const kind = getFileKind(name);
    const meta = KIND_META[kind];
    const { blobUrl, loading, fetch: fetchBlob } = useAuthBlob(url);
    const [modal, setModal] = useState(false);
    // Previewable in-browser without Google Docs
    const canPreviewDirect = (["image","video","audio","pdf","text","csv"] as FileKind[]).includes(kind);

    const handleClick = async (e: React.MouseEvent) => {
        e.preventDefault();
        if (loading) return;
        const obj = await fetchBlob();
        // The serve URL needs an auth header, so opening it in a new tab just
        // bounces through login to the dashboard — never do that. If the blob
        // couldn't be fetched, fail quietly.
        if (!obj) return;
        if (canPreviewDirect || kind === "word" || kind === "excel") {
            setModal(true);
        } else {
            // Trigger download for truly unsupported types
            const a = document.createElement("a");
            a.href = obj; a.download = name; a.click();
        }
    };

    return (
        <>
            <button type="button" onClick={handleClick}
                className="flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors text-left w-56 sm:w-64 bg-surface-50 hover:bg-surface-100 border border-surface-200">
                {/* Icon tile */}
                <div className={clsx("w-10 h-10 rounded-lg flex items-center justify-center shrink-0", meta.bg)}>
                    {loading
                        ? <svg className={clsx("w-5 h-5 animate-spin", meta.text)} viewBox="0 0 24 24" fill="none"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/></svg>
                        : <FileKindIcon kind={kind} className="w-5 h-5" />
                    }
                </div>
                {/* Name + type label */}
                <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold truncate text-surface-800">{name}</p>
                    <p className="text-2xs mt-0.5 text-surface-400">{meta.label}</p>
                </div>
                {/* Open hint */}
                <svg className="w-4 h-4 shrink-0 text-surface-500"
                    fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7"/>
                </svg>
            </button>
            {modal && blobUrl && (
                <PreviewModal src={blobUrl} name={name} kind={kind}
                    rawUrl={url} onClose={() => setModal(false)} />
            )}
        </>
    );
}

function LockIcon() {
    return (
        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <rect x="3" y="11" width="18" height="11" rx="2"/>
            <path d="M7 11V7a5 5 0 0110 0v4"/>
        </svg>
    );
}

// ─── Hooks ────────────────────────────────────────────────────────────────────

function useStaffSearch(query: string) {
    return useQuery({
        queryKey: ["staff-search", query],
        queryFn: () => commentApi.searchUsers(query).then(r => r.users),
        staleTime: 15_000,
        placeholderData: [],
    });
}

/** Colleagues' emails are searchable only for those who may list staff accounts. */
function useStaffSearchHint(): string {
    const { can } = usePermissions();
    return can("users.view") ? "Search by name or email…" : "Search by name…";
}

function useAllStaff() {
    return useQuery({
        queryKey: ["all-staff"],
        queryFn: () => commentApi.searchUsers("").then(r => r.users),
        staleTime: 60_000,
    });
}

// ─── Entity search hook ──────────────────────────────────────────────────────

function useEntitySearch(query: string, enabled: boolean) {
    return useQuery({
        queryKey: ["entity-search", query],
        queryFn:  () => channelApi.entitySearch(query),
        staleTime: 10_000,
        placeholderData: { results: [] },
        enabled: enabled && query.length >= 1,
    });
}

// Status colour map shared between entity popup and entity chip
const ENTITY_STATUS_COLOURS: Record<string, string> = {
    pending:       "bg-surface-100 text-surface-500",
    processing:    "bg-brand-50 text-brand-700",
    completed:     "bg-success-light text-success-dark",
    shipped:       "bg-info-light text-info-dark",
    delivered:     "bg-success-light text-success-dark",
    cancelled:     "bg-danger-light text-danger",
    draft:         "bg-surface-100 text-surface-500",
    in_progress:   "bg-brand-50 text-brand-700",
    pending_approval: "bg-warning-light text-warning-dark",
    approved:      "bg-success-light text-success-dark",
    urgent:        "bg-danger-light text-danger",
};

function entityStatusCls(status: string): string {
    return ENTITY_STATUS_COLOURS[status] ?? "bg-surface-100 text-surface-500";
}

// ─── Entity picker popup ──────────────────────────────────────────────────────

function EntityPickerPopup({
    query,
    onSelect,
    onDismiss,
}: {
    query: string;
    onSelect: (entity: EntitySearchResult) => void;
    onDismiss: () => void;
}) {
    const { data } = useEntitySearch(query, true);
    const results  = data?.results ?? [];

    if (!results.length) return (
        <div className="absolute bottom-full left-0 mb-2 w-72 bg-white rounded-xl border border-surface-200 shadow-xl py-2 z-50">
            <div className="flex items-center justify-between px-3 py-1">
                <p className="text-xs text-surface-400">
                    {query.length < 1 ? "Type to search orders…" : "No results found"}
                </p>
                <button
                    onMouseDown={e => { e.preventDefault(); onDismiss(); }}
                    className="text-surface-500 hover:text-surface-500 transition-colors p-0.5 rounded"
                    aria-label="Close"
                >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                    </svg>
                </button>
            </div>
        </div>
    );

    return (
        <div className="absolute bottom-full left-0 mb-2 w-80 bg-white rounded-xl border border-surface-200 shadow-xl py-1 z-50 max-h-64 overflow-y-auto">
            <div className="flex items-center justify-between px-3 pt-1.5 pb-1">
                <p className="text-2xs font-bold text-surface-400 uppercase tracking-widest">
                    Tag an order or production order
                </p>
                <button
                    onMouseDown={e => { e.preventDefault(); onDismiss(); }}
                    className="text-surface-500 hover:text-surface-500 transition-colors p-0.5 rounded"
                    aria-label="Close picker"
                >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                    </svg>
                </button>
            </div>
            {results.map(r => (
                <button
                    key={`${r.type}:${r.id}`}
                    onMouseDown={e => { e.preventDefault(); onSelect(r); }}
                    className="w-full flex items-start gap-2.5 px-3 py-2 hover:bg-surface-50 text-left transition-colors"
                >
                    {/* Type icon */}
                    <div className={`mt-0.5 w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${
                        r.type === "order" ? "bg-brand-50" : "bg-accent-50"
                    }`}>
                        {r.type === "order" ? (
                            <svg className="w-3.5 h-3.5 text-brand-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/>
                            </svg>
                        ) : (
                            <svg className="w-3.5 h-3.5 text-accent-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M9 3H5a2 2 0 00-2 2v4m6-6h10a2 2 0 012 2v4M9 3v18m0 0h10a2 2 0 002-2V9M9 21H5a2 2 0 01-2-2V9m0 0h18"/>
                            </svg>
                        )}
                    </div>
                    <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-bold text-surface-900 font-mono">{r.label}</span>
                            <span className={`text-2xs px-1.5 py-0.5 rounded-full font-medium ${entityStatusCls(r.status)}`}>
                                {r.status.replace(/_/g, " ")}
                            </span>
                        </div>
                        <p className="text-2xs text-surface-500 truncate mt-0.5">{r.subtitle}</p>
                        <p className="text-2xs text-surface-400">{r.meta}</p>
                    </div>
                </button>
            ))}
        </div>
    );
}

// ─── Mention popup ────────────────────────────────────────────────────────────

function MentionPopup({ query, onSelect }: { query: string; onSelect: (u: MentionUser) => void }) {
    const { data: users = [] } = useStaffSearch(query);
    if (!users.length) return null;
    return (
        <div className="absolute bottom-full left-0 mb-2 w-64 bg-white rounded-xl border border-surface-200 shadow-xl py-1 z-50 max-h-36 sm:max-h-48 overflow-y-auto">
            {users.map(u => (
                <button key={u.id} onMouseDown={e => { e.preventDefault(); onSelect(u); }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-surface-50 text-left">
                    <Avatar initials={u.initials} name={u.name} />
                    <div className="min-w-0">
                        <p className="text-xs font-semibold text-surface-800 truncate">{u.name}</p>
                        {u.email && <p className="text-2xs text-surface-400 truncate">{u.email}</p>}
                    </div>
                </button>
            ))}
        </div>
    );
}

// ─── Quick replies (WhatsApp Business direction, PR 4) ───────────────────────
//
// Saved messages for the whole business, inserted with `/`. {order},
// {customer} and {name} are filled from the thread at insert time; a value
// the thread does not have is left blank rather than left as a brace.

export function fillQuickReply(body: string, fill: Record<string, string>): string {
    return body.replace(/\{(order|customer|name)\}/gi, (_, k: string) => fill[k.toLowerCase()] ?? "");
}

function QuickReplyPopup({ query, fill, onSelect, onManage }: {
    query: string; fill: Record<string, string>; onSelect: (q: QuickReply) => void; onManage: () => void;
}) {
    const { isAdmin } = usePermissions();
    const { data, isLoading } = useQuery({ queryKey: ["quick-replies"], queryFn: () => quickRepliesApi.list(), staleTime: 60_000 });
    const needle = query.trim().toLowerCase();
    const rows = (data?.quick_replies ?? []).filter(q => !needle || q.title.toLowerCase().includes(needle) || q.body.toLowerCase().includes(needle));
    return (
        <div className="absolute bottom-full left-0 right-0 sm:right-auto sm:w-96 mb-2 bg-white rounded-xl border border-surface-200 shadow-xl py-1 z-50 max-h-56 overflow-y-auto" role="listbox" aria-label="Quick replies">
            <p className="px-3 pt-1.5 pb-1 text-2xs font-bold uppercase tracking-wider text-surface-400">Quick replies</p>
            {isLoading ? <p className="px-3 py-2 text-xs text-surface-400">Loading…</p>
                : rows.length === 0 ? <p className="px-3 py-2 text-xs text-surface-400">{needle ? "No quick reply matches." : "No quick replies saved yet."}</p>
                : rows.map(q => (
                    <button key={q.id} role="option" onMouseDown={e => { e.preventDefault(); onSelect(q); }}
                        className="w-full px-3 py-2 hover:bg-surface-50 text-left">
                        <p className="text-xs font-semibold text-surface-800 truncate">{q.title}</p>
                        <p className="text-2xs text-surface-500 line-clamp-1">{fillQuickReply(q.body, fill)}</p>
                    </button>
                ))}
            {isAdmin && (
                <button onMouseDown={e => { e.preventDefault(); onManage(); }} className="w-full px-3 py-2 text-left text-2xs font-bold text-brand-600 hover:bg-brand-50 border-t border-surface-100">
                    Manage quick replies
                </button>
            )}
        </div>
    );
}

function QuickRepliesModal({ onClose }: { onClose: () => void }) {
    const qc = useQueryClient();
    const toast = useToastStore();
    const { isAdmin } = usePermissions();
    const { data } = useQuery({ queryKey: ["quick-replies"], queryFn: () => quickRepliesApi.list() });
    const [editing, setEditing] = useState<{ id: number | null; title: string; body: string } | null>(null);
    const done = () => { qc.invalidateQueries({ queryKey: ["quick-replies"] }); setEditing(null); };
    const save = useMutation({
        mutationFn: (e: { id: number | null; title: string; body: string }) => e.id ? quickRepliesApi.update(e.id, { title: e.title, body: e.body }) : quickRepliesApi.create({ title: e.title, body: e.body }),
        onSuccess: done,
        onError: (err: unknown) => toast.error((err as { message?: string })?.message || "Could not save that quick reply."),
    });
    const remove = useMutation({ mutationFn: (id: number) => quickRepliesApi.remove(id), onSuccess: done,
        onError: () => toast.error("Could not delete that quick reply.") });
    const rows = data?.quick_replies ?? [];
    return (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center sm:justify-center bg-black/30" onClick={onClose} role="dialog" aria-modal="true" aria-label="Quick replies">
            <div className="w-full sm:w-[480px] max-h-[85vh] flex flex-col bg-white rounded-t-[20px] sm:rounded-2xl shadow-2xl" onClick={e => e.stopPropagation()}>
                <div className="flex items-center gap-2 px-4 py-3 border-b border-surface-200">
                    <span className="text-sm font-bold text-surface-900">Quick replies</span>
                    <span className="text-2xs text-surface-400">type / in a message</span>
                    {isAdmin && !editing && <button onClick={() => setEditing({ id: null, title: "", body: "" })} className="ml-auto px-3 py-1 rounded-full text-xs font-bold bg-brand-500 text-white hover:bg-brand-600">Add</button>}
                    <button onClick={onClose} aria-label="Close" className={clsx("w-7 h-7 rounded-full text-surface-400 hover:bg-surface-100", (!isAdmin || editing) && "ml-auto")}>✕</button>
                </div>
                <div className="flex-1 overflow-y-auto px-4 py-3">
                    {editing ? (
                        <div className="flex flex-col gap-2">
                            <input value={editing.title} onChange={e => setEditing({ ...editing, title: e.target.value })} placeholder="Title, e.g. Ready for collection" maxLength={80}
                                className="input text-sm" aria-label="Title" />
                            <textarea value={editing.body} onChange={e => setEditing({ ...editing, body: e.target.value })} rows={4} maxLength={2000}
                                placeholder="Hello {customer}, your order {order} is ready for collection." className="input text-sm resize-none" aria-label="Message" />
                            <p className="text-2xs text-surface-400">{"{order}, {customer} and {name} are filled from the conversation."}</p>
                            <div className="flex gap-2 justify-end">
                                <button onClick={() => setEditing(null)} className="btn-secondary text-xs">Cancel</button>
                                <button onClick={() => save.mutate(editing)} disabled={save.isPending || editing.title.trim().length < 2 || !editing.body.trim()} className="btn-primary text-xs">{save.isPending ? "Saving…" : "Save"}</button>
                            </div>
                        </div>
                    ) : rows.length === 0 ? (
                        <p className="text-sm text-surface-400 text-center py-6">{isAdmin ? "No quick replies yet. Add the messages you send every day." : "No quick replies yet. An admin can add them."}</p>
                    ) : rows.map(q => (
                        <div key={q.id} className="flex items-start gap-2 py-2 border-b border-surface-100 last:border-0">
                            <div className="flex-1 min-w-0">
                                <p className="text-sm font-semibold text-surface-900">{q.title}</p>
                                <p className="text-xs text-surface-500 whitespace-pre-wrap">{q.body}</p>
                            </div>
                            {isAdmin && (
                                <div className="flex gap-1 shrink-0">
                                    <button onClick={() => setEditing({ id: q.id, title: q.title, body: q.body })} className="text-2xs font-bold text-surface-600 hover:text-brand-600 px-2 py-1">Edit</button>
                                    <button onClick={() => remove.mutate(q.id)} className="text-2xs font-bold text-surface-400 hover:text-danger px-2 py-1">Delete</button>
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

function ForwardModal({ channelId, messageId, onClose }: { channelId: number; messageId: number; onClose: () => void }) {
    const qc = useQueryClient();
    const toast = useToastStore();
    const [q, setQ] = useState("");
    const channels = (qc.getQueryData<{ channels: Channel[] }>(["channels"])?.channels ?? []).filter(c => c.id !== channelId);
    const needle = q.trim().toLowerCase();
    const rows = channels.filter(c => !needle || c.name.toLowerCase().includes(needle));
    const fwd = useMutation({
        mutationFn: (to: number) => channelApi.forward(channelId, messageId, to),
        onSuccess: (_r, to) => { toast.success(`Forwarded to ${channels.find(c => c.id === to)?.name ?? "the conversation"}.`); qc.invalidateQueries({ queryKey: ["channels"] }); onClose(); },
        onError: (err: unknown) => toast.error((err as { message?: string })?.message || "Could not forward that message."),
    });
    return (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center sm:justify-center bg-black/30" onClick={onClose} role="dialog" aria-modal="true" aria-label="Forward to">
            <div className="w-full sm:w-[400px] max-h-[75vh] flex flex-col bg-white rounded-t-[20px] sm:rounded-2xl shadow-2xl" onClick={e => e.stopPropagation()}>
                <div className="flex items-center gap-2 px-4 py-3 border-b border-surface-200">
                    <span className="text-sm font-bold text-surface-900">Forward to</span>
                    <button onClick={onClose} aria-label="Close" className="ml-auto w-7 h-7 rounded-full text-surface-400 hover:bg-surface-100">✕</button>
                </div>
                <div className="px-3 pt-2">
                    <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search conversations" aria-label="Search conversations"
                        className="w-full bg-surface-100 rounded-lg px-3 py-2 text-sm outline-none focus:bg-white focus:ring-1 focus:ring-brand-300" />
                </div>
                <div className="flex-1 overflow-y-auto px-2 py-2">
                    {rows.length === 0 ? <p className="text-sm text-surface-400 text-center py-6">No other conversation.</p> : rows.map(c => (
                        <button key={c.id} onClick={() => fwd.mutate(c.id)} disabled={fwd.isPending}
                            className="w-full flex items-center gap-3 px-2 py-2 rounded-xl hover:bg-surface-50 text-left disabled:opacity-50">
                            {c.type === "dm"
                                ? <div className={clsx("w-9 h-9 rounded-full bg-gradient-to-br flex items-center justify-center text-2xs font-bold text-white", avatarGradient(c.name))}>{initialsOf(c.name)}</div>
                                : <div className="w-9 h-9 rounded-xl bg-surface-800 text-white flex items-center justify-center text-sm font-bold">#</div>}
                            <span className="text-sm text-surface-800 truncate">{c.name}</span>
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}

// ─── Rich composer: parse body tokens into visual pill nodes ─────────────────
//
// Converts raw @[Name](user:id) and #[Label](entity:type:id) tokens into
// styled inline pill spans. Used by both the transparent-overlay composer
// in CommsHub and the inline thread composers on detail pages.

// ─── Short composer tokens ───────────────────────────────────────────────────
//
// The wire format is `#[Label](entity:order:12)` / `@[Name](user:3)`. Putting
// that in the textarea is what caused the caret to drift: the mirror can only
// keep the caret honest if it occupies EXACTLY the textarea's width, so a long
// raw token forced either a displaced caret or a stretch of dead space.
//
// So the textarea holds only what you actually want to see — `#POS-260715-IDQLG`
// — and we expand to the wire format at send. The mirror then styles those same
// characters with colour alone: identical metrics, tight highlight, no gap.

export type TokenTarget =
    | { kind: "user"; id: number }
    | { kind: "entity"; type: string; id: number };

/** `#POS-1` → `#[POS-1](entity:order:9)` for every label we inserted. */
export function expandTokens(text: string, map: Record<string, TokenTarget>): string {
    // Longest labels first so "POS-1" can't clobber the start of "POS-12".
    const labels = Object.keys(map).sort((a, b) => b.length - a.length);
    let out = text;
    for (const label of labels) {
        const t = map[label];
        const needle = (t.kind === "user" ? "@" : "#") + label;
        const token =
            t.kind === "user"
                ? `@[${label}](user:${t.id})`
                : `#[${label}](entity:${t.type}:${t.id})`;
        out = out.split(needle).join(token);
    }
    return out;
}

/**
 * Mirror nodes for the SHORT-token composer. Highlights the labels we inserted
 * using colour only — no padding, margin, font-size or weight, since any of
 * those change the metrics and would drift the caret again.
 */
export function parseComposerNodes(
    body: string,
    map: Record<string, TokenTarget>,
): React.ReactNode[] {
    const labels = Object.keys(map).sort((a, b) => b.length - a.length);
    if (!labels.length) return [<span key="t0">{body}</span>];

    const nodes: React.ReactNode[] = [];
    let i = 0;
    let buf = "";
    const flush = () => {
        if (buf) { nodes.push(<span key={"t" + i}>{buf}</span>); buf = ""; }
    };

    outer: while (i < body.length) {
        const ch = body[i];
        if (ch === "#" || ch === "@") {
            for (const label of labels) {
                const t = map[label];
                if ((t.kind === "user") !== (ch === "@")) continue;
                const needle = ch + label;
                if (body.startsWith(needle, i)) {
                    flush();
                    nodes.push(
                        <span key={"k" + i}
                            className={"rounded " + (t.kind === "user"
                                ? "bg-brand-100 text-brand-700"
                                : "bg-brand-50 text-brand-700")}>
                            {needle}
                        </span>,
                    );
                    i += needle.length;
                    continue outer;
                }
            }
        }
        buf += ch;
        i++;
    }
    flush();
    return nodes;
}

export function parseBodyToNodes(body: string): React.ReactNode[] {
    const nodes: React.ReactNode[] = [];
    const re = /(@\[([^\]]+)\]\(user:\d+\)|#\[([^\]]+)\]\(entity:[^)]+\))/g;
    let last = 0;
    let m: RegExpExecArray | null;

    // CARET ALIGNMENT — read before changing anything here.
    //
    // This mirror sits under a transparent <textarea> that owns the caret. The
    // browser positions that caret from the textarea's RAW value, so every token
    // we draw must occupy EXACTLY the raw text's width. Previously the raw
    // `#[POS-260626-V7YAR](entity:order:123)` (~37 chars) was drawn as a short
    // pill (icon + 16-char label at text-xs), so the caret sat ~160px right of
    // what you saw.
    //
    // Fix: render every raw character — the markup around the label is made
    // transparent, not removed — and style with COLOUR ONLY. Padding, margin,
    // font-size, weight and letter-spacing all change the metrics and would
    // reintroduce the drift, so none are used. Wrapping also stays identical
    // because the character run is unchanged.
    const hidden = (s: string, key: string) => (
        <span key={key} className="opacity-0">{s}</span>
    );

    while ((m = re.exec(body)) !== null) {
        if (m.index > last) nodes.push(<span key={"t" + last}>{body.slice(last, m.index)}</span>);
        const raw = m[0];
        const i   = m.index;

        if (raw.startsWith("@")) {
            const name  = m[2];
            const close = raw.slice(raw.indexOf("]("));   // "](user:12)"
            nodes.push(
                <span key={"m" + i} className="rounded bg-brand-100 text-brand-700">
                    {hidden("@[", "mo" + i)}
                    {name}
                    {hidden(close, "mc" + i)}
                </span>
            );
        } else {
            const label   = m[3];
            const close   = raw.slice(raw.indexOf("]("));  // "](entity:order:12)"
            const isOrder = raw.includes("entity:order:");
            nodes.push(
                <span key={"e" + i}
                    className={"rounded " + (isOrder
                        ? "bg-brand-50 text-brand-700"
                        : "bg-accent-50 text-accent-700")}>
                    {hidden("#[", "eo" + i)}
                    {label}
                    {hidden(close, "ec" + i)}
                </span>
            );
        }
        last = i + raw.length;
    }
    if (last < body.length) nodes.push(<span key={"t" + last}>{body.slice(last)}</span>);
    return nodes;
}

// ─── Member picker ────────────────────────────────────────────────────────────

function MemberPicker({ selected, onToggle, excludeIds = [], label = "Add members" }: {
    selected: MentionUser[]; onToggle: (u: MentionUser) => void;
    excludeIds?: number[]; label?: string;
}) {
    const [q, setQ] = useState("");
    const searchHint = useStaffSearchHint();
    const { data: results = [] } = useStaffSearch(q);
    const filtered = results.filter(u => !excludeIds.includes(u.id));

    return (
        <div>
            <label className="label text-xs">{label}</label>
            {selected.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                    {selected.map(u => (
                        <span key={u.id} className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-brand-50 border border-brand-200 text-brand-700 text-2xs font-semibold">
                            {u.name}
                            <button onClick={() => onToggle(u)} className="hover:text-danger ml-0.5">×</button>
                        </span>
                    ))}
                </div>
            )}
            <input className="input text-sm" value={q} onChange={e => setQ(e.target.value)} placeholder={searchHint} />
            {filtered.length > 0 && (
                <div className="mt-1 border border-surface-200 rounded-xl overflow-hidden max-h-40 overflow-y-auto">
                    {filtered.map(u => {
                        const isSelected = selected.some(s => s.id === u.id);
                        return (
                            <button key={u.id} onClick={() => onToggle(u)}
                                className={clsx("w-full flex items-center gap-2.5 px-3 py-2 text-left text-xs transition-colors", isSelected ? "bg-brand-50" : "hover:bg-surface-50")}>
                                <Avatar initials={u.initials} name={u.name} />
                                <div className="flex-1 min-w-0">
                                    <p className="font-semibold text-surface-800 truncate">{u.name}</p>
                                    {u.email && <p className="text-surface-400 truncate">{u.email}</p>}
                                </div>
                                {isSelected && (
                                    <svg className="w-4 h-4 text-brand-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7"/>
                                    </svg>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

// ─── Non-member @mention prompt ──────────────────────────────────────────────
//
// Shown when a user @-mentions someone who is not yet a member of the channel.
// For spaces, the user can add them inline; for DMs (impossible to have non-members)
// this should never appear.

function NonMemberPrompt({
    user,
    channelId,
    channelName,
    isDm,
    onAddAndInsert,
    onInsertAnyway,
    onCancel,
}: {
    user: MentionUser;
    channelId: number;
    channelName: string;
    isDm: boolean;
    onAddAndInsert: () => void;
    onInsertAnyway: () => void;
    onCancel: () => void;
}) {
    const [adding, setAdding] = useState(false);
    const qc = useQueryClient();

    const handleAdd = async () => {
        setAdding(true);
        try {
            await channelApi.addMember(channelId, user.id);
            qc.invalidateQueries({ queryKey: ["channel-detail", channelId] });
            qc.invalidateQueries({ queryKey: ["channels"] });
            onAddAndInsert();
        } catch {
            // If add fails (e.g. no admin rights), still let them mention
            onInsertAnyway();
        } finally {
            setAdding(false);
        }
    };

    return (
        <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/40 p-4"
            onMouseDown={e => { if (e.target === e.currentTarget) onCancel(); }}>
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5 flex flex-col gap-4">
                <div className="flex items-start gap-3">
                    <div className="w-9 h-9 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                        <svg className="w-5 h-5 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>
                        </svg>
                    </div>
                    <div>
                        <h3 className="text-sm font-bold text-surface-900">
                            {user.name} isn't a member
                        </h3>
                        <p className="text-xs text-surface-500 mt-1">
                            <span className="font-semibold text-surface-700">{user.name}</span> is not in{" "}
                            <span className="font-semibold text-surface-700">{channelName}</span>.
                            They won't be notified and won't see this message unless added.
                        </p>
                    </div>
                </div>

                <div className="flex flex-col gap-2">
                    <button
                        onClick={handleAdd}
                        disabled={adding}
                        className="w-full py-2.5 rounded-xl bg-brand-600 text-white text-sm font-semibold hover:bg-brand-700 disabled:opacity-50 transition-colors flex items-center justify-center gap-2"
                    >
                        {adding ? (
                            <>
                                <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/>
                                </svg>
                                Adding…
                            </>
                        ) : (
                            <>
                                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M18 9v3m0 0v3m0-3h3m-3 0h-3m-2-5a4 4 0 11-8 0 4 4 0 018 0zM3 20a6 6 0 0112 0v1H3v-1z"/>
                                </svg>
                                Add {user.name} and mention
                            </>
                        )}
                    </button>
                    <button
                        onClick={onInsertAnyway}
                        className="w-full py-2 rounded-xl border border-surface-200 text-surface-600 text-sm hover:bg-surface-50 transition-colors"
                    >
                        Mention anyway (they won't see it)
                    </button>
                    <button
                        onClick={onCancel}
                        className="w-full py-2 rounded-xl text-surface-400 text-sm hover:text-surface-600 transition-colors"
                    >
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    );
}

// Convert pasted HTML to markdown-ish plain text so formatting is preserved in the bubble renderer
function htmlToMarkdown(html: string): string {
    const div = document.createElement("div");
    div.innerHTML = html;

    const walk = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        const el = node as HTMLElement;
        const tag = el.tagName.toLowerCase();
        const inner = Array.from(el.childNodes).map(walk).join("");

        switch (tag) {
            case "b": case "strong": return `**${inner}**`;
            case "i": case "em":    return `*${inner}*`;
            case "code":            return `\`${inner}\``;
            case "pre":             return `\`${inner.trim()}\``;
            case "a":               return inner; // strip links, keep text
            case "br":              return "\n";
            case "p":               return inner + "\n";
            case "div":             return inner + "\n";
            case "li": {
                const parentTag = (el.parentElement?.tagName ?? "").toLowerCase();
                if (parentTag === "ol") {
                    const idx = Array.from(el.parentElement!.children).indexOf(el) + 1;
                    return `${idx}. ${inner}\n`;
                }
                return `- ${inner}\n`;
            }
            case "ul": case "ol":   return inner;
            case "h1":              return `# ${inner}\n`;
            case "h2":              return `## ${inner}\n`;
            case "h3":              return `### ${inner}\n`;
            case "blockquote":      return inner.split("\n").map(l => `> ${l}`).join("\n") + "\n";
            default:                return inner;
        }
    };

    return walk(div)
        .replace(/\n{3,}/g, "\n\n") // collapse excessive blank lines
        .trim();
}


function Composer({ channelId, channelName, channelType, channelContextType, channelMemberIds, replyTo, onClearReply, onSent, onEditLast, incomingFiles, onIncomingHandled, draftRef, insertRef, fill }: {
    channelId: number;
    /** Values for a quick reply's {order}, {customer} and {name}. */
    fill?: Record<string, string>;
    /** ↑ in an empty composer edits your last message (desk). */
    onEditLast?: () => void;
    /** Files dropped on the thread, handed to the composer to upload. */
    incomingFiles?: FileList | File[] | null;
    onIncomingHandled?: () => void;
    /** The live draft, readable by the desktop info panel's Assist. */
    draftRef?: React.MutableRefObject<string>;
    /** How the info panel inserts an Assist answer into the composer. */
    insertRef?: React.MutableRefObject<((t: string) => void) | null>;
    channelName?: string;
    channelType?: string;
    /** "order" | "production_order" for an order thread: Assist can then draft the customer's message. */
    channelContextType?: string | null;
    /** Set of user IDs who are already members — used to guard @mentions */
    channelMemberIds?: Set<number>;
    replyTo?: ChannelMessage | null;
    onClearReply?: () => void; onSent: (msg: ChannelMessage) => void;
}) {
    const [body, setBody]               = useState("");
    const [mentionQ, setMentionQ]       = useState<string | null>(null);
    const [mentionStart, setStart]      = useState(0);
    const [entityQ, setEntityQ]         = useState<string | null>(null);
    const [entityStart, setEntityStart] = useState(0);
    // `/` at the start of the box opens the quick replies (WhatsApp Business).
    const [slashQ, setSlashQ]           = useState<string | null>(null);
    const [manageQuick, setManageQuick] = useState(false);
    // The composer holds SHORT, human tokens (`#POS-260715-IDQLG`, `@Jane Doe`)
    // — never the long wire form — so the mirror can draw them at exactly the
    // textarea's width: caret stays aligned, no dead space, tight highlight.
    // This maps a token's label back to its entity so we can expand to the wire
    // format (`#[Label](entity:order:12)`) on send. Nothing else changes.
    const [tokenMap, setTokenMap] = useState<Record<string, TokenTarget>>({});
    // Enter sends on a physical keyboard; on touch the Return key makes a newline
    // and Send is an explicit tap. That is the platform convention everywhere else
    // on a phone, it stops Return firing off half-typed messages, and it retires
    // the ↵ toggle on touch — handing its width back to the text, which is the
    // narrowest thing in the row.
    const isCoarsePointer = typeof window !== "undefined"
        && window.matchMedia?.("(pointer: coarse)").matches === true;
    const [enterToSend, setEnterToSend] = useState(!isCoarsePointer);
    // Pending non-member mention — shows the add-member prompt before inserting
    const [pendingMention, setPendingMention] = useState<MentionUser | null>(null);
    // Each picked file is its own little state machine: uploading → ready,
    // or failed with a visible retry. Failure used to be a console.error and
    // a silently vanished file — the sender only found out when the recipient
    // asked where the photo was.
    const [pending, setPending] = useState<PendingUpload[]>([]);
    const textareaRef                   = useRef<HTMLTextAreaElement>(null);
    const fileInputRef                  = useRef<HTMLInputElement>(null);
    // The Assist sheet, opened from the ✦ inside the pill (WhatsApp Business
    // direction, 23 Oct 2026). It replaced a permanent chip row above the
    // composer that the keyboard pushed off every phone screen.
    const [assistOpen, setAssistOpen]   = useState(false);
    const insertText = useCallback((t: string) => {
        setBody(prev => (prev.trim() ? prev.replace(/\s*$/, "") + "\n" + t : t));
        setTimeout(() => textareaRef.current?.focus(), 0);
    }, []);
    if (draftRef) draftRef.current = body;
    useEffect(() => { if (insertRef) insertRef.current = insertText; return () => { if (insertRef) insertRef.current = null; }; }, [insertRef, insertText]);
    // Files dropped on the thread arrive here (handleFiles is defined below).
    const incomingRef = useRef<FileList | File[] | null>(null);
    const { user }                      = useAuthStore();
    const toast                         = useToastStore();

    // ── Keyboard ──────────────────────────────────────────────────────────────
    // Nothing to do here any more. The shell follows the keyboard frame by
    // frame (AdminLayout → useViewportFrame), and the thread pane's resize
    // anchoring (ChannelView) keeps the newest message in view the instant
    // the pane shrinks. The 100 ms "scroll once the keyboard has settled"
    // timer that used to live here was one of the four out-of-step movements
    // in the owner's recording of 22 Oct 2026, so it is gone.

    // Focus textarea when channel changes (desktop barcode scanner / keyboard)
    useEffect(() => {
        if (window.innerWidth >= 640) {
            setTimeout(() => textareaRef.current?.focus(), 50);
        }
    }, [channelId]);

    // Revoke blob preview URLs when composer unmounts to avoid memory leaks
    const previewsRef = useRef<string[]>([]);
    useEffect(() => () => { previewsRef.current.forEach(URL.revokeObjectURL); }, []);

    const readyAttachments = pending.filter(p => p.status === "ready" && p.att).map(p => p.att!);
    const anyUploading     = pending.some(p => p.status === "uploading");
    const anyFailed        = pending.some(p => p.status === "failed");

    const sendMutation = useMutation({
        mutationFn: () => {
            const attachmentMarkdown = readyAttachments.map(a =>
                a.is_image
                    ? `![${a.name}](${a.url})`
                    : `[📎 ${a.name}](${a.url})`
            ).join("\n");
            // Expand the short composer tokens to the wire format the backend
            // parses into linked_entities. A label the user has since edited
            // simply won't match and goes out as plain text.
            const wireBody = expandTokens(body.trim(), tokenMap);
            const fullBody = [wireBody, attachmentMarkdown].filter(Boolean).join("\n") || " ";
            return channelApi.send(channelId, {
                body: fullBody,
                reply_to_id: replyTo?.id ?? null,
            });
        },
        onSuccess: data => {
            setBody("");
            setTokenMap({});
            setPending([]);
            onSent(data.message);
            onClearReply?.();
        },
        // The draft is untouched on failure — body and attachments are only
        // cleared above — so "try again" is just pressing send again.
        onError: () => toast.error("Message didn't send — check your connection and try again."),
    });

    // isPending guards the double-tap: two quick taps on Send used to fire the
    // mutation twice and post the message twice. Failed uploads block sending
    // rather than being silently dropped — retry them or remove them first.
    const canSend = (body.trim().length > 0 || readyAttachments.length > 0)
        && !anyUploading && !anyFailed && !sendMutation.isPending;

    /** Upload one picked file, tracking its chip through the states. */
    const uploadOne = async (key: string, file: File) => {
        try {
            // Compress images before upload (WebP, ≤6MB) — same optimiser as
            // product photos — so big phone shots go up fast at good quality.
            let toUpload: File = file;
            if (file.type.startsWith("image/")) {
                const { smartCompressImage } = await import("@/utils/compressImage");
                toUpload = await smartCompressImage(file);
            }
            const att = await channelApi.uploadAttachment(toUpload);
            setPending(prev => prev.map(p => p.key === key ? { ...p, status: "ready", att } : p));
        } catch (e) {
            console.error("Upload failed for", file.name, e);
            setPending(prev => prev.map(p => p.key === key ? { ...p, status: "failed" } : p));
        }
    };

    const handleFiles = (files: FileList | null) => {
        if (!files || files.length === 0) return;
        const room = Math.max(0, 10 - pending.length);
        for (const file of Array.from(files).slice(0, room)) {
            const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
            // Local preview immediately from the File object (no auth needed)
            const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
            if (previewUrl) previewsRef.current.push(previewUrl);
            setPending(prev => [...prev, { key, file, previewUrl, status: "uploading" }]);
            void uploadOne(key, file);
        }
    };

    useEffect(() => {
        if (!incomingFiles || incomingFiles === incomingRef.current) return;
        incomingRef.current = incomingFiles;
        const list = incomingFiles instanceof FileList ? incomingFiles : null;
        if (list) handleFiles(list);
        else {
            const dt = new DataTransfer();
            (incomingFiles as File[]).forEach(f => dt.items.add(f));
            handleFiles(dt.files);
        }
        onIncomingHandled?.();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [incomingFiles]);

    const retryUpload = (key: string) => {
        const entry = pending.find(p => p.key === key);
        if (!entry) return;
        setPending(prev => prev.map(p => p.key === key ? { ...p, status: "uploading" } : p));
        void uploadOne(key, entry.file);
    };

    const removeUpload = (key: string) => {
        const entry = pending.find(p => p.key === key);
        if (entry?.previewUrl) {
            URL.revokeObjectURL(entry.previewUrl);
            previewsRef.current = previewsRef.current.filter(u => u !== entry.previewUrl);
        }
        setPending(prev => prev.filter(p => p.key !== key));
    };

    const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        const val    = e.target.value;
        setBody(val);
        const cursor = e.target.selectionStart;
        const before = val.slice(0, cursor);

        // @mention detection
        const at = before.match(/@([^@\n]*)$/);
        if (at) { setMentionQ(at[1]); setStart(cursor - at[0].length); setEntityQ(null); }
        else setMentionQ(null);

        // # entity tag detection - only when @ popup is not open.
        // Must be a FRESH tag being typed: a `#` at the start or after
        // whitespace, with no spaces since (order codes never contain one).
        // The old /#([^#\n]*)$/ matched everything after the last `#`, so once a
        // tag was in the box every further keystroke re-opened the picker and
        // searched "#POS-260715-IDQLG Have you seen the Code?" → "No results found".
        if (!at) {
            const hash = before.match(/(?:^|\s)#([^\s#]*)$/);
            if (hash) { setEntityQ(hash[1]); setEntityStart(cursor - hash[1].length - 1); }
            else setEntityQ(null);
        }

        // Quick replies: the whole box is "/" plus what you have typed so far.
        setSlashQ(val.startsWith("/") && !val.includes("\n") && !at ? val.slice(1) : null);

        if (user) whisperTyping(channelId, { id: user.id, name: user.first_name ?? "" });
    };

    const insertQuickReply = (q: QuickReply) => {
        setBody(fillQuickReply(q.body, fill ?? {}));
        setSlashQ(null);
        setTimeout(() => { const ta = textareaRef.current; if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } }, 0);
    };

    const doInsertMention = (u: MentionUser) => {
        // Short token in the box; expanded to the wire format on send.
        const token  = `@${u.name}`;
        setTokenMap(m => ({ ...m, [u.name]: { kind: "user", id: u.id } }));
        const before = body.slice(0, mentionStart);
        const after  = body.slice(textareaRef.current?.selectionStart ?? mentionStart);
        // Always leave a trailing space — it separates the tag from whatever is
        // typed next, which also stops the picker re-triggering on the tag.
        const pad    = after.startsWith(" ") ? "" : " ";
        setBody(before + token + pad + after);
        setMentionQ(null);
        // Put the caret right after what we inserted — otherwise it jumps to the
        // end of the message and typing continues in the wrong place.
        const caret = before.length + token.length + pad.length;
        setTimeout(() => {
            const ta = textareaRef.current;
            if (!ta) return;
            ta.focus();
            ta.setSelectionRange(caret, caret);
        }, 0);
    };

    const insertMention = (u: MentionUser) => {
        // For DMs membership is implicit; also skip guard if we have no member data yet.
        const isDm = channelType === "dm";
        if (!isDm && channelMemberIds && channelMemberIds.size > 0 && !channelMemberIds.has(u.id)) {
            setMentionQ(null);
            setPendingMention(u);
            return;
        }
        doInsertMention(u);
    };

    const insertEntity = (entity: EntitySearchResult) => {
        // Short token in the box; expanded to the wire format on send.
        const token  = `#${entity.label}`;
        setTokenMap(m => ({
            ...m,
            [entity.label]: { kind: "entity", type: entity.type, id: entity.id },
        }));
        const before = body.slice(0, entityStart);
        const after  = body.slice(textareaRef.current?.selectionStart ?? entityStart);
        // Always leave a trailing space — it separates the tag from whatever is
        // typed next, which also stops the picker re-triggering on the tag.
        const pad    = after.startsWith(" ") ? "" : " ";
        setBody(before + token + pad + after);
        setEntityQ(null);
        // Put the caret right after the inserted tag (see doInsertMention).
        const caret = before.length + token.length + pad.length;
        setTimeout(() => {
            const ta = textareaRef.current;
            if (!ta) return;
            ta.focus();
            ta.setSelectionRange(caret, caret);
        }, 0);
    };

    return (
        <>
        <div
            className="px-1.5 sm:px-4 pt-1.5 pb-1.5 sm:pb-2 shrink-0 chat-paper sm:bg-white"
            style={{
                // Only the home-indicator inset. This used to add keyboardHeight to
                // lift the composer over the keyboard, which was right while the app
                // shell ran the full window height and therefore extended UNDER the
                // keyboard. The shell is now sized to visualViewport.height, so it
                // already stops at the top of the keyboard — adding keyboardHeight on
                // top of that double-compensates, padding the composer by ~330px
                // inside a ~420px shell and swallowing the thread.
                paddingBottom: "env(safe-area-inset-bottom, 0px)",
            }}
        >
            {/* Reply context */}
            {replyTo && (
                <div className="flex items-center gap-2 mb-2 px-3 py-1.5 rounded-lg bg-surface-50 border border-surface-200 text-xs">
                    <span className="text-surface-400">Replying to</span>
                    <span className="font-semibold text-surface-700 truncate">{replyTo.user?.name}</span>
                    <span className="text-surface-400 truncate flex-1">: {stripMarkdown(replyTo.body).slice(0, 60)}</span>
                    <button onClick={onClearReply} className="text-surface-400 hover:text-danger ml-auto shrink-0 w-8 h-8 flex items-center justify-center rounded-full"
                        aria-label="Cancel reply">✕</button>
                </div>
            )}

            {/* Attachment previews */}
            {pending.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                    {pending.map(p => {
                        const kind = getFileKind(p.att?.name ?? p.file.name);
                        const meta = KIND_META[kind];
                        return (
                            <div key={p.key} className="relative group/att">
                                {kind === "image" && p.previewUrl ? (
                                    <div className={clsx(
                                        "w-16 h-16 rounded-xl overflow-hidden border bg-surface-100",
                                        p.status === "failed" ? "border-danger" : "border-surface-200",
                                    )}>
                                        <img src={p.previewUrl} alt={p.file.name}
                                            className={clsx("w-full h-full object-contain", p.status !== "ready" && "opacity-50")} />
                                    </div>
                                ) : (
                                    <div className={clsx(
                                        "flex items-center gap-2 border rounded-xl px-2.5 py-2 max-w-[160px]",
                                        p.status === "failed" ? "border-danger bg-danger-light/30" : "border-surface-200",
                                    )}>
                                        <div className={clsx("w-7 h-7 rounded-lg flex items-center justify-center shrink-0", meta.bg)}>
                                            <FileKindIcon kind={kind} className="w-4 h-4" />
                                        </div>
                                        <div className="min-w-0">
                                            <p className="text-2xs text-surface-700 font-medium truncate">{p.file.name}</p>
                                            <p className={clsx("text-2xs", p.status === "failed" ? "text-danger font-semibold" : meta.text)}>
                                                {p.status === "uploading" ? "Uploading…" : p.status === "failed" ? "Failed" : meta.label}
                                            </p>
                                        </div>
                                    </div>
                                )}

                                {/* Per-file spinner while its upload is in flight */}
                                {p.status === "uploading" && (
                                    <div className="absolute inset-0 rounded-xl bg-white/40 flex items-center justify-center pointer-events-none">
                                        <svg className="w-5 h-5 animate-spin text-brand-600" viewBox="0 0 24 24" fill="none">
                                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/>
                                        </svg>
                                    </div>
                                )}

                                {/* Failed: retry front and centre — a vanished photo is a
                                    lost message; the sender must SEE it failed. */}
                                {p.status === "failed" && (
                                    <button onClick={() => retryUpload(p.key)} title="Retry upload"
                                        className="absolute inset-0 rounded-xl bg-danger/10 flex items-center justify-center">
                                        <span className="w-7 h-7 rounded-full bg-danger text-white flex items-center justify-center shadow">
                                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                                <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/>
                                            </svg>
                                        </span>
                                    </button>
                                )}

                                {/* Always tappable on touch — hover-only made it unreachable on phones */}
                                <button onClick={() => removeUpload(p.key)} title="Remove"
                                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-surface-700 text-white text-2xs flex items-center justify-center leading-none shadow sm:opacity-0 sm:group-hover/att:opacity-100 transition-opacity">
                                    ✕
                                </button>
                            </div>
                        );
                    })}
                </div>
            )}

            {/* Main input */}
            <div className="relative">
                {mentionQ !== null && <MentionPopup query={mentionQ} onSelect={insertMention} />}
                {entityQ  !== null && <EntityPickerPopup query={entityQ} onSelect={insertEntity} onDismiss={() => setEntityQ(null)} />}
                {slashQ   !== null && <QuickReplyPopup query={slashQ} fill={fill ?? {}} onSelect={insertQuickReply} onManage={() => { setSlashQ(null); setManageQuick(true); }} />}
                {manageQuick && <QuickRepliesModal onClose={() => setManageQuick(false)} />}
                {/* Assist — a sheet on a phone, a card above the pill on a desk */}
                <AssistSheet
                    channelId={channelId}
                    draft={body}
                    hasOrder={!!channelContextType}
                    open={assistOpen}
                    onClose={() => setAssistOpen(false)}
                    onInsert={insertText}
                />
                {/* Tighter gutters on phone: the text is the narrowest thing here and
                    every px of chrome comes straight out of it. Desktop keeps its
                    roomier px-3/gap-1.5. */}
                {/* The floating pill (Signal direction, owner 22 Oct 2026): a soft grey
                    capsule that turns white and takes the brand edge when you are in
                    it; the + and Send are round so they read as buttons at a glance. */}
                {/* WhatsApp's pill (owner, 23 Oct 2026): the text leads, then the
                    paperclip and the ✦ Assist button INSIDE the pill; Send is the
                    round brand button beside it. */}
                <div className="flex items-end gap-1 sm:gap-1.5">
                <div className="flex-1 min-w-0 flex items-end gap-0.5 bg-white sm:bg-surface-100 rounded-[22px] border border-surface-200 sm:border-transparent shadow-[0_1px_1px_rgba(0,0,0,0.06)] sm:shadow-none focus-within:bg-white focus-within:border-brand-300 pl-2.5 pr-1 py-1 transition-colors">
                    <input ref={fileInputRef} type="file" multiple
                        accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.txt,.csv"
                        className="hidden"
                        onChange={e => { handleFiles(e.target.files); e.target.value = ""; }} />

                    {/* Rich composer: transparent textarea + visual mirror overlay.
                        Three boxes, and the order matters (owner, 22 Oct 2026, "the
                        cursor is mixed with the text"):
                          1. the SCROLL box — padding and max height live here;
                          2. an inner RELATIVE box with no padding, sized by the mirror;
                          3. the mirror, and the textarea at inset-0 of box 2.
                        The textarea's box is then the mirror's box to the pixel: same
                        left edge, same width (so both wrap at the same place), same
                        height for as many lines as there are. The previous shape put
                        the padding and the scroll on the SAME box the textarea was
                        inset to, so the textarea sat 6px up and left of the glyphs,
                        wrapped 12px later, and — because inset-0 only covers the
                        scrollport — stopped at 160px while the mirror kept growing,
                        at which point the textarea scrolled inside itself and every
                        caret sat a line above the text. No JS sizes the textarea any
                        more; inset-0 does. */}
                    <div className="flex-1 self-center min-w-0 max-h-40 overflow-y-auto px-1.5 py-1.5">
                      <div className="relative">
                        <div aria-hidden="true"
                            className="composer-mirror pointer-events-none text-sm leading-5 whitespace-pre-wrap break-words select-none w-full"
                            style={{ wordBreak: "break-word", minHeight: "20px" }}>
                            {body
                                ? parseComposerNodes(body, tokenMap)
                                : <span className="text-surface-400">
                                    {window.innerWidth < 640
                                        ? "Message"
                                        : enterToSend
                                            ? "Message…  Enter to send · # order · @ person"
                                            : "Message…  Ctrl+Enter to send · # order · @ person"
                                    }
                                  </span>
                            }
                            {/* Zero-width space keeps the last line's height correct */}
                            <span className="select-none">{"​"}</span>
                        </div>

                        {/* Textarea sits exactly over the mirror — same font/line-height, transparent text */}
                        <textarea ref={textareaRef} value={body} onChange={handleChange}
                            rows={1}
                            className="absolute inset-0 w-full text-sm leading-5 bg-transparent resize-none outline-none focus:outline-none focus:ring-0 border-0 shadow-none overflow-hidden"
                            style={{ color: "transparent", caretColor: "rgb(15 23 42)" }}
                            onPaste={e => {
                                // A pasted screenshot or file becomes an attachment (desk).
                                if (e.clipboardData.files && e.clipboardData.files.length > 0) {
                                    e.preventDefault();
                                    handleFiles(e.clipboardData.files);
                                    return;
                                }
                                const html = e.clipboardData.getData("text/html");
                                if (!html) return;
                                e.preventDefault();
                                const md = htmlToMarkdown(html);
                                const ta = textareaRef.current!;
                                const start = ta.selectionStart;
                                const end   = ta.selectionEnd;
                                const next  = body.slice(0, start) + md + body.slice(end);
                                setBody(next);
                                requestAnimationFrame(() => {
                                    ta.selectionStart = ta.selectionEnd = start + md.length;
                                });
                            }}
                            onKeyDown={e => {
                                if (e.key === "Enter" && mentionQ === null) {
                                    const isMobile = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
                                    if (!isMobile) {
                                        if (enterToSend && !e.shiftKey) { e.preventDefault(); if (canSend && !sendMutation.isPending) sendMutation.mutate(); }
                                        else if (!enterToSend && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (canSend && !sendMutation.isPending) sendMutation.mutate(); }
                                    }
                                }
                                if (e.key === "Escape") { setMentionQ(null); setEntityQ(null); setSlashQ(null); }
                                // ↑ in an empty box edits your last message, as on WhatsApp Web.
                                if (e.key === "ArrowUp" && body === "" && mentionQ === null && entityQ === null && onEditLast) { e.preventDefault(); onEditLast(); }
                            }}
                        />
                      </div>
                    </div>

                    {/* Attach — the paperclip, inside the pill as on WhatsApp */}
                    <button onClick={() => fileInputRef.current?.click()} title="Add a photo, file or order"
                        disabled={pending.length >= 10}
                        aria-label="Add a photo, file or order"
                        className="shrink-0 w-10 h-10 sm:w-8 sm:h-8 flex items-center justify-center rounded-full text-surface-500 hover:text-brand-600 hover:bg-surface-100 disabled:opacity-40 transition-colors">
                        <svg className="w-[22px] h-[22px] sm:w-[18px] sm:h-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.9}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
                        </svg>
                    </button>
                    {/* Assist */}
                    <button onClick={() => setAssistOpen(v => !v)} title="Assist: summarise, translate, draft, replies"
                        aria-label="Assist" aria-expanded={assistOpen}
                        className={clsx("shrink-0 w-10 h-10 sm:w-8 sm:h-8 flex items-center justify-center rounded-full transition-colors text-lg sm:text-base leading-none",
                            assistOpen ? "bg-brand-50 text-brand-600" : "text-brand-500 hover:bg-brand-50")}>
                        ✦
                    </button>
                    {/* Enter mode toggle — physical keyboards only. On touch there is
                        nothing to toggle: Return makes a newline, Send sends. */}
                    {!isCoarsePointer && (
                        <button onClick={() => setEnterToSend(v => !v)}
                            title={enterToSend ? "Enter sends - click to switch" : "Enter = newline - click to switch"}
                            className={clsx(
                                "shrink-0 w-7 h-7 flex items-center justify-center rounded-lg transition-colors text-xs font-bold",
                                enterToSend ? "bg-brand-50 text-brand-600" : "bg-surface-100 text-surface-500"
                            )}>
                            ↵
                        </button>
                    )}

                </div>
                    {/* Send */}
                    <button onClick={() => { if (canSend) sendMutation.mutate(); }}
                        disabled={!canSend || sendMutation.isPending}
                        aria-label="Send"
                        className="shrink-0 w-11 h-11 sm:w-8 sm:h-8 rounded-full bg-brand-500 text-white flex items-center justify-center hover:bg-brand-600 active:bg-brand-700 disabled:opacity-35 transition-colors tap-target">
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.4}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 19V5M5 12l7-7 7 7"/>
                        </svg>
                    </button>
                </div>
            </div>
        </div>

        {/* Non-member @mention prompt */}
        {pendingMention && (
            <NonMemberPrompt
                user={pendingMention}
                channelId={channelId}
                channelName={channelName ?? "this space"}
                isDm={channelType === "dm"}
                onAddAndInsert={() => { doInsertMention(pendingMention); setPendingMention(null); }}
                onInsertAnyway={() => { doInsertMention(pendingMention); setPendingMention(null); }}
                onCancel={() => setPendingMention(null)}
            />
        )}
        </>
    );
}

// ─── Entity chip - tappable linked entity in a message ───────────────────────

// EntityChip below is legacy and unrendered — MessageContent uses
// EntityChipWithPreview. The per-type routing table lives there, beside the
// component that actually paints chips.


function EntityChip({ entity, isOwn }: { entity: LinkedEntity; isOwn: boolean }) {
    const navigate = useNavigate();
    const label    = entity.label;
    const cfg      = ENTITY_CHIP[entity.type] ?? ENTITY_CHIP.order;

    return (
        <button
            onClick={() => navigate(cfg.href(entity.id))}
            className={[
                "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-xs font-bold whitespace-nowrap",
                "border transition-colors cursor-pointer",
                cfg.tone,
            ].join(" ")}
            title={`Open ${cfg.noun} ${label}`}
        >
            {/* Type icon */}
            <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d={cfg.icon}/>
            </svg>
            {label}
            {/* External link arrow */}
            <svg className="w-2.5 h-2.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/>
            </svg>
        </button>
    );
}

// ─── Read ticks ───────────────────────────────────────────────────────────────
// WhatsApp's language, this app's colours (owner, 2026-08-28): a single grey
// tick = sent but read by nobody yet; a green dot + double tick in the
// luminous success green = read. In a Space the reader COUNT sits beside the
// ticks (a group has many readers, not one), and long-press / hover names
// them via the title. Derived entirely from each member's read pointer —
// nothing is stored per message.

/** On my own message: each @mentioned person — replied, seen, or not yet. */
function MentionStatus({ message, people }: { message: ChannelMessage; people: ChannelRead[] }) {
    const state = (r: ChannelRead) =>
        (r.last_posted_message_id ?? 0) > message.id ? "replied"
            : (r.last_read_message_id ?? 0) >= message.id ? "seen" : "waiting";
    return (
        <span className="inline-flex items-center gap-1 ml-1">
            {people.map(r => {
                const st = state(r);
                const first = (r.name || "Someone").split(" ")[0];
                return (
                    <span key={r.user_id}
                        title={`${r.name || "Someone"}: ${st === "replied" ? "replied" : st === "seen" ? "seen, not replied yet" : "not seen yet"}`}
                        className={clsx("inline-flex items-center gap-0.5 rounded-full px-1.5 text-[10px] font-medium leading-4",
                            st === "replied" ? "bg-success-50 text-success-700" : st === "seen" ? "bg-amber-50 text-amber-800" : "bg-surface-100 text-surface-500")}>
                        {st === "replied" ? "↩" : st === "seen" ? "👁" : "•"} {first}
                    </span>
                );
            })}
        </span>
    );
}

function Ticks({ readers, others }: {
    /** Names of the OTHER members whose pointer has passed this message. */
    readers: string[];
    /** How many other members there are in total (1 in a DM). */
    others: number;
}) {
    const read = readers.length > 0;
    return (
        <span
            className={clsx(
                "inline-flex items-center gap-1",
                read ? "text-success-vivid" : "text-surface-400",
            )}
            title={read ? `Read by ${readers.join(", ")}` : "Sent · not read yet"}
        >
            {read && <span className="w-1.5 h-1.5 rounded-full bg-success-vivid" aria-hidden="true" />}
            {read ? (
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-label="Read">
                    <path d="M2.5 13.5l3.5 3.5L13 9.5" />
                    <path d="M9.5 13.5l3.5 3.5L21.5 9" />
                </svg>
            ) : (
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-label="Sent">
                    <path d="M5 13.5l4 4L19 7.5" />
                </svg>
            )}
            {read && others > 1 && (
                <span className="text-2xs font-bold tabular-nums">{readers.length}</span>
            )}
        </span>
    );
}

// ─── Message content - splits text bubble from bare attachments ───────────────

function MessageContent({ body, isOwn, linkedEntities, entityPreviews, timeLabel, ticks, first = true, senderName, replyTo, edited = false, highlighted = false }: {
    body: string;
    /** Search in chat: ring the bubble. */
    highlighted?: boolean;
    isOwn: boolean;
    linkedEntities?: LinkedEntity[];
    entityPreviews?: Record<string, EntityPreview>;
    /** Clock time rendered bottom-right inside the bubble, as Nuru does it. */
    timeLabel?: string;
    /** Read-receipt ticks (own messages only), rendered beside the time. */
    ticks?: React.ReactNode;
    /** First bubble of a run: gets the tail and the square corner. */
    first?: boolean;
    /** Sender's name inside the bubble (spaces only, first bubble of a run). */
    senderName?: string;
    /** The quoted message, drawn inside the bubble above the text. */
    replyTo?: { user_name: string | null; body: string } | null;
    edited?: boolean;
}) {
    const { textContent, images, files } = parseBody(body);
    const hasText        = textContent.length > 0;
    const hasAttachments = images.length > 0 || files.length > 0;
    const chips          = linkedEntities ?? [];

    // ONE message, ONE card. An image and its caption used to render as a
    // bare floating picture with a separate text bubble — two things on
    // screen for one thing said, and attachment-only messages carried no
    // timestamp or ticks at all. Now every message is a single bubble:
    // media at the top, caption beneath it, entity chips, then the meta row
    // (time + ticks) — WhatsApp's shape in this app's own colours.
    const media = [
        ...images.map(x => ({ url: x.url, name: x.name, kind: "image" as FileKind })),
        ...files.map(x  => ({ url: x.url, name: x.name, kind: getFileKind(x.name) })),
    ];
    const visuals = media.filter(m => m.kind === "image" || m.kind === "video");
    const audios  = media.filter(m => m.kind === "audio");
    const docs    = media.filter(m => !["image", "video", "audio"].includes(m.kind));
    const cols    = visuals.length > 1;

    // The meta sits on the LAST line of the text, floated right, so a short
    // message is one line with its time beside it and a long one tucks the
    // time under its last words — WhatsApp's shape. Media bubbles keep it as
    // a row under the caption.
    const meta = timeLabel && (
        <span className={clsx(
            "inline-flex items-center gap-1 text-[10.5px] leading-none tabular-nums text-surface-500 whitespace-nowrap",
            hasAttachments ? "flex justify-end mt-1" : "float-right ml-2.5 mt-[7px] -mb-0.5 relative top-[1px]",
        )}>{edited && <span className="italic">edited ·</span>}{timeLabel}{ticks}</span>
    );

    return (
        <div className={clsx(
            // rem, not px: the bubble follows the phone's text-size setting.
            "relative rounded-[10px] text-[0.9375rem] leading-[1.35] break-words w-fit max-w-full shadow-[0_1px_1px_rgba(0,0,0,0.09)]",
            // WhatsApp Business direction (owner, 23 Oct 2026): white for everyone
            // else, a pale brand tint for what YOU sent, dark text on both so a
            // long run of your own messages stays readable on the paper.
            isOwn ? "bg-brand-100 text-surface-900" : "bg-white text-surface-900",
            // The tail sits on the TOP corner of the first bubble of a run only;
            // later bubbles in the run are plain (see .bub-tail-* in index.css).
            first && (isOwn ? "bub-tail-r rounded-tr-[2px]" : "bub-tail-l rounded-tl-[2px]"),
            highlighted && "ring-2 ring-brand-400",
            // Media cards hug their content with a thin frame, WhatsApp-style;
            // text-only bubbles keep the classic padding.
            hasAttachments ? "p-1" : "px-2.5 pt-1.5 pb-[6px]",
            isOwn && "ml-auto",
        )}>
            {senderName && (
                <span className="block text-xs font-bold text-brand-700 leading-tight mb-0.5 line-clamp-1">{senderName}</span>
            )}
            {replyTo && (
                /* Quote INSIDE the bubble, a brand bar on its left, one line only:
                   the quote is a pointer back, not a re-read.
                   line-clamp-1, NOT truncate: truncate is white-space:nowrap, and a
                   no-wrap line sets the bubble's MINIMUM width to the whole quote,
                   which pushed the bubble off the left of a phone screen. A clamped
                   line still wraps for sizing, so the bubble stays inside its column. */
                <span className="block border-l-[3px] border-brand-500 bg-black/[.05] rounded-md pl-2 pr-2 py-1 mb-1 text-xs leading-tight min-w-0">
                    <span className="block font-bold text-brand-700 line-clamp-1">{replyTo.user_name ?? "Someone"}</span>
                    <span className="block text-surface-500 line-clamp-1">{stripMarkdown(replyTo.body)}</span>
                </span>
            )}
            {/* Media grid — the picture leads */}
            {visuals.length > 0 && (
                <div className={clsx("grid gap-1 max-w-[280px] overflow-hidden rounded-xl", cols ? "grid-cols-2" : "grid-cols-1")}>
                    {visuals.map((m, i) => m.kind === "image"
                        ? <AuthImage key={`v${i}`} url={m.url} alt={m.name} isOwn={isOwn} grid={cols} />
                        : <AuthVideo key={`v${i}`} url={m.url} name={m.name} isOwn={isOwn} grid={cols} />)}
                </div>
            )}
            {(audios.length > 0 || docs.length > 0) && (
                <div className={clsx("flex flex-col gap-1.5", visuals.length > 0 && "mt-1.5")}>
                    {audios.map((m, i) => <AuthAudio    key={`a${i}`} url={m.url} name={m.name} isOwn={isOwn} />)}
                    {docs.map((m, i)   => <AuthFileLink key={`d${i}`} url={m.url} name={m.name} isOwn={isOwn} />)}
                </div>
            )}

            {/* Caption + chips + meta share the card with the media */}
            {(hasText || chips.length > 0 || timeLabel) && (
                <div className={clsx("min-w-0", hasAttachments && "px-1.5 pt-1 pb-0.5")}>
                    {hasText && <RenderTextOnly body={textContent} isOwn={isOwn} />}
                    {chips.length > 0 && (
                        <div className={clsx("flex flex-wrap gap-1 overflow-x-auto", hasText && "mt-1.5")}>
                            {chips.map((e, i) => <EntityChipWithPreview key={i} entity={e} isOwn={false} />)}
                        </div>
                    )}
                    {meta}
                </div>
            )}
        </div>
    );
}

// Text-only renderer (no attachment parsing - already stripped by parseBody)
function RenderTextOnly({ body, isOwn }: { body: string; isOwn: boolean }) {
    // Belt-and-suspenders: strip any entity tokens not already removed by parseBody
    const cleanBody = body.replace(/#\[([^\]]+)\]\(entity:[^)]+\)/g, "");
    const parts = cleanBody.split(/(@\[[^\]]+\]\(user:\d+\))/g);
    const nodes: React.ReactNode[] = [];
    parts.forEach((part, i) => {
        const mention = part.match(/^@\[([^\]]+)\]\(user:(\d+)\)$/);
        if (mention) {
            nodes.push(
                <span key={`m${i}`} className={clsx(
                    "font-semibold px-1 py-0.5 rounded text-xs",
                    isOwn ? "bg-white/70 text-brand-700" : "bg-brand-100 text-brand-700"
                )}>@{mention[1]}</span>
            );
        } else {
            nodes.push(...renderInlineMarkdown(part, isOwn, `t${i}`));
        }
    });
    return <>{nodes}</>;
}

// ─── Message bubble ───────────────────────────────────────────────────────────

function MessageBubble({ message, channelId, currentUserId, onReply, onDeleted, onEdited, onReaction, continued = false, ticks, showAvatar = false, highlighted = false, startEditing = false, onEditStarted }: {
    message: ChannelMessage; channelId: number; currentUserId?: number;
    /** Search in chat: this message matches (and the current one is ringed). */
    highlighted?: boolean;
    /** The composer asked (↑) to edit this message. */
    startEditing?: boolean;
    onEditStarted?: () => void;
    /** Spaces show who is talking; a DM has only one other person, so no avatar (WhatsApp). */
    showAvatar?: boolean;
    onReply: (m: ChannelMessage) => void; onDeleted: (id: number) => void;
    /** Called with the server-confirmed message after a successful edit. */
    onEdited: (m: ChannelMessage) => void;
    /** Called with the server-confirmed reactions map after a successful toggle. */
    onReaction: (messageId: number, reactions: Record<string, number[]>) => void;
    /** Same author, moments after the previous message: drop the avatar and header. */
    continued?: boolean;
    /** Read-receipt ticks, provided for the viewer's own messages. */
    ticks?: React.ReactNode;
}) {
    const [hovering, setHovering]           = useState(false);
    const [sheet, setSheet]                 = useState(false);
    // Business extras (PR 4): translate this one message; forward it to a space.
    const [translation, setTranslation]     = useState<null | { lang: "en" | "sw"; text: string | null; error: string | null }>(null);
    const [forwardOpen, setForwardOpen]     = useState(false);
    const translateMutation = useMutation({
        mutationFn: (lang: "en" | "sw") => channelApi.assist(channelId, { action: "translate", text: message.body, language: lang }),
        onMutate: (lang) => { setTranslation({ lang, text: null, error: null }); },
        onSuccess: (r, lang) => setTranslation({ lang, text: r.text, error: null }),
        onError: (err: unknown, lang) => setTranslation({ lang, text: null, error: (err as { message?: string })?.message || "Assist could not translate this." }),
    });
    const [confirmDelete, setConfirmDelete] = useState(false);
    // Touch: a long press opens the action sheet; a swipe to the right replies
    // (WhatsApp's two gestures). Pointer events, touch only — a mouse keeps the
    // hover bar. A press that moves more than 10px is a scroll, not a press.
    const pressRef = useRef<{ x: number; y: number; timer: number; moved: boolean } | null>(null);
    const onPointerDown = (e: React.PointerEvent) => {
        if (e.pointerType !== "touch") return;
        const timer = window.setTimeout(() => { pressRef.current = null; setSheet(true); try { navigator.vibrate?.(8); } catch { /* no haptics */ } }, 420);
        pressRef.current = { x: e.clientX, y: e.clientY, timer, moved: false };
    };
    const onPointerMove = (e: React.PointerEvent) => {
        const p = pressRef.current; if (!p) return;
        if (Math.abs(e.clientX - p.x) > 10 || Math.abs(e.clientY - p.y) > 10) { p.moved = true; window.clearTimeout(p.timer); }
    };
    const onPointerEnd = (e: React.PointerEvent) => {
        const p = pressRef.current; if (!p) return;
        window.clearTimeout(p.timer); pressRef.current = null;
        const dx = e.clientX - p.x, dy = e.clientY - p.y;
        if (e.type === "pointerup" && dx > 56 && Math.abs(dy) < 28) onReply(message);
    };
    const [editing, setEditing]             = useState(false);
    const [draft, setDraft]                 = useState(message.body);
    const [editError, setEditError]         = useState<string | null>(null);
    const isOwn    = message.user?.id === currentUserId;
    const isSystem = message.type === "system";

    // You can edit your own message at any age (ChannelController::editMessage);
    // the (edited) marker keeps the change visible to everyone in the space.
    const canEdit = isOwn;
    // Backend (ChannelController::deleteMessage) allows the author OR
    // admin/super_admin to delete any message - the "other people's
    // messages" toolbar below previously had no delete option at all, so
    // admins had no way to moderate messages through the UI even though
    // the API already supports it.
    const { isAdmin } = usePermissions();

    const deleteMutation = useMutation({
        mutationFn: () => channelApi.deleteMessage(channelId, message.id),
        onSuccess: () => onDeleted(message.id),
    });
    const editMutation = useMutation({
        mutationFn: (body: string) => channelApi.edit(channelId, message.id, body),
        onSuccess: (data) => {
            onEdited(data.message);
            setEditing(false);
            setEditError(null);
        },
        // Surface the server's own words (403 not yours / 422 window lapsed)
        // in place rather than failing silently.
        onError: (err: unknown) => {
            const msg = (err as { response?: { data?: { message?: string } } })?.response?.data?.message;
            setEditError(msg ?? "Could not save that edit.");
        },
    });

    const beginEdit = () => { setDraft(message.body); setEditError(null); setEditing(true); };
    useEffect(() => { if (startEditing && !editing) { beginEdit(); onEditStarted?.(); } /* eslint-disable-line react-hooks/exhaustive-deps */ }, [startEditing]);
    const saveEdit  = () => {
        const body = draft.trim();
        if (!body || body === message.body) { setEditing(false); return; }
        editMutation.mutate(body);
    };
    const reactMutation = useMutation({
        mutationFn: (emoji: string) => channelApi.react(channelId, message.id, emoji),
        // Optimistic update: apply the toggle locally before the server responds
        // so the reactor gets instant feedback even if WebSockets are slow.
        onMutate: (emoji: string) => {
            const prev = message.reactions ?? {};
            const userId = currentUserId ?? -1;
            const users  = prev[emoji] ? [...prev[emoji]] : [];
            const idx    = users.indexOf(userId);
            const next: Record<string, number[]> = { ...prev };
            if (idx !== -1) {
                const filtered = users.filter(id => id !== userId);
                if (filtered.length === 0) delete next[emoji];
                else next[emoji] = filtered;
            } else {
                next[emoji] = [...users, userId];
            }
            onReaction(message.id, next);
            return { previousReactions: prev }; // snapshot for rollback
        },
        onSuccess: (data) => {
            // Replace optimistic state with the authoritative server value.
            // This also handles the case where Reverb is down — the reactor's
            // own UI is always in sync regardless of WebSocket availability.
            onReaction(message.id, data.reactions);
        },
        onError: (_err, _emoji, ctx) => {
            // Roll back to pre-mutation state on network/server error.
            if (ctx?.previousReactions !== undefined) {
                onReaction(message.id, ctx.previousReactions);
            }
        },
    });

    if (isSystem) {
        return (
            <div className="flex justify-center py-1.5 px-6">
                {/* WhatsApp's pale yellow system pill on the paper. */}
                <span className="text-2xs text-[#5b4a00] bg-[#fff4c2] shadow-[0_1px_1px_rgba(0,0,0,0.08)] px-2.5 py-1 rounded-lg text-center">{message.body}</span>
            </div>
        );
    }

    return (
        <div className={clsx(
                // Nuru's outline: the row is an end-aligned flex, and the side is
                // chosen by justify — not by reversing the row. Your own messages
                // carry no avatar at all; the position already says they're yours.
                // Gutters: tight on a phone, wide on a desk so the thread reads as a
                // column, as WhatsApp Web does. The tail needs 7px of room outside
                // the bubble, hence the inner px on the column below.
                "group relative flex items-end gap-1.5 px-2 sm:px-6 lg:px-12",
                continued ? "py-px" : "pt-2 pb-px",
                isOwn ? "justify-end" : "justify-start",
            )}
            data-mid={message.id}
            onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)}
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
            onContextMenu={e => { if (pressRef.current || sheet) e.preventDefault(); }}
            style={{ WebkitTouchCallout: "none" } as React.CSSProperties}>
            {!isOwn && showAvatar && (
                continued
                    // Spacer keeps a run's bubbles in one column under the avatar.
                    ? <div className="w-7 shrink-0" aria-hidden />
                    : <Avatar initials={message.user?.initials ?? "?"} name={message.user?.name} />
            )}
            <div className={clsx("relative min-w-0 max-w-[84%] sm:max-w-[62%] flex flex-col", isOwn ? "items-end pr-[7px]" : "items-start pl-[7px]")}>
                {/* Bubble + hover toolbar */}
                <div className="flex items-end gap-1.5 relative">
                    {/* Toolbar. ABSOLUTE, deliberately: it used to be an in-flow sibling
                        of the bubble in this row, and at ~197px wide with shrink-0 it ate
                        most of the 78% the bubble was allowed — leaving ~120px, so long
                        messages wrapped one word per line. opacity-0 hides a thing; it
                        does not un-reserve its space. Out of flow, the bubble gets the
                        full width and still hugs short text.
                        Also sm:-gated: it is hover-only, and a touch screen has no hover,
                        so on a phone it was stealing that width for something that could
                        never be shown. */}
                    {isOwn && (
                        <div className={clsx(
                            // Anchored ABOVE the bubble, not beside it: beside would run
                            // ~197px past the row and re-open horizontal scroll on a phone.
                            // right-0 grows leftwards into empty canvas, so it can't overflow.
                            "absolute bottom-full mb-1 right-0 z-10",
                            "hidden sm:flex items-center gap-0.5 bg-white border border-surface-200 rounded-xl shadow-lg px-1.5 py-1 transition-opacity duration-100",
                            hovering ? "opacity-100" : "opacity-0 pointer-events-none"
                        )}>
                            {["👍","❤️","😄","🎉"].map(e => (
                                <button key={e} onClick={() => reactMutation.mutate(e)} aria-label={`React ${e}`}
                                    className="text-sm w-7 h-7 flex items-center justify-center rounded-lg hover:bg-surface-100 hover:scale-125 transition-all">{e}</button>
                            ))}
                            <div className="w-px h-4 bg-surface-200 mx-0.5" />
                            <button onClick={() => translateMutation.mutate("sw")} title="Translate" aria-label="Translate"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-brand-500 hover:bg-brand-50 transition-colors text-sm leading-none">✦</button>
                            <button onClick={() => setForwardOpen(true)} title="Forward to a space" aria-label="Forward to a space"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-brand-600 hover:bg-surface-100 transition-colors">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 10H11a8 8 0 00-8 8v2M21 10l-6 6M21 10l-6-6"/>
                                </svg>
                            </button>
                            <button onClick={() => onReply(message)} title="Reply" aria-label="Reply"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-brand-600 hover:bg-surface-100 transition-colors">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h10a8 8 0 018 8v2M3 10l6 6M3 10l6-6"/>
                                </svg>
                            </button>
                            {canEdit && (
                                <button onClick={beginEdit} title="Edit message"
                                    className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-brand-600 hover:bg-surface-100 transition-colors"
                                    aria-label="Edit message">
                                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
                                    </svg>
                                </button>
                            )}
                            <button onClick={() => setConfirmDelete(true)} title="Delete"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-danger hover:bg-danger/10 transition-colors"
                                aria-label="Delete">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>
                                </svg>
                            </button>
                        </div>
                    )}
                    {editing ? (
                        /* Edit in place — the message stays where it sits in the
                           conversation, so you keep the context you are correcting. */
                        <div className={clsx("w-full min-w-[16rem] rounded-2xl border border-brand-300 bg-white p-2 shadow-sm", isOwn && "self-end")}>
                            <textarea
                                autoFocus
                                value={draft}
                                onChange={e => setDraft(e.target.value)}
                                onKeyDown={e => {
                                    if (e.key === "Escape") { e.preventDefault(); setEditing(false); }
                                    // Enter saves, Shift+Enter adds a line — same contract as the composer.
                                    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveEdit(); }
                                }}
                                rows={Math.min(6, Math.max(2, draft.split("\n").length))}
                                className="w-full resize-none bg-transparent text-sm text-surface-900 outline-none px-1.5 py-1"
                                aria-label="Edit message"
                            />
                            {editError && <p className="text-2xs text-danger px-1.5 pb-1">{editError}</p>}
                            <div className="flex items-center justify-end gap-2 px-1.5 pb-0.5">
                                <span className="text-2xs text-surface-400 mr-auto">Enter to save · Esc to cancel</span>
                                <button onClick={() => setEditing(false)}
                                    className="text-2xs font-semibold text-surface-500 hover:text-surface-800 px-2 py-1">Cancel</button>
                                <button onClick={saveEdit} disabled={editMutation.isPending}
                                    className="text-2xs font-bold text-white bg-brand-600 hover:bg-brand-700 disabled:opacity-50 rounded-lg px-3 py-1">
                                    {editMutation.isPending ? "Saving…" : "Save"}
                                </button>
                            </div>
                        </div>
                    ) : (
                    <MessageContent body={message.body} isOwn={isOwn} timeLabel={fmtClock(message.created_at)}
                        linkedEntities={message.linked_entities} entityPreviews={message.entity_previews} ticks={ticks}
                        first={!continued} edited={!!message.edited_at} replyTo={message.reply_to} highlighted={highlighted}
                        senderName={!isOwn && !continued && showAvatar ? (message.user?.name ?? "Unknown") : undefined} />
                    )}
                    {/* Same as above, mirrored to the right of the bubble. */}
                    {!isOwn && (
                        <div className={clsx(
                            // Mirrored: grows rightwards from the row's left edge, which
                            // starts after the avatar — so it also stays on-screen.
                            "absolute bottom-full mb-1 left-0 z-10",
                            "hidden sm:flex items-center gap-0.5 bg-white border border-surface-200 rounded-xl shadow-lg px-1.5 py-1 transition-opacity duration-100",
                            hovering ? "opacity-100" : "opacity-0 pointer-events-none"
                        )}>
                            {["👍","❤️","😄","🎉"].map(e => (
                                <button key={e} onClick={() => reactMutation.mutate(e)} aria-label={`React ${e}`}
                                    className="text-sm w-7 h-7 flex items-center justify-center rounded-lg hover:bg-surface-100 hover:scale-125 transition-all">{e}</button>
                            ))}
                            <div className="w-px h-4 bg-surface-200 mx-0.5" />
                            <button onClick={() => translateMutation.mutate("sw")} title="Translate" aria-label="Translate"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-brand-500 hover:bg-brand-50 transition-colors text-sm leading-none">✦</button>
                            <button onClick={() => setForwardOpen(true)} title="Forward to a space" aria-label="Forward to a space"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-brand-600 hover:bg-surface-100 transition-colors">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 10H11a8 8 0 00-8 8v2M21 10l-6 6M21 10l-6-6"/>
                                </svg>
                            </button>
                            <button onClick={() => onReply(message)} title="Reply" aria-label="Reply"
                                className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-brand-600 hover:bg-surface-100 transition-colors">
                                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h10a8 8 0 018 8v2M3 10l6 6M3 10l6-6"/>
                                </svg>
                            </button>
                            {isAdmin && (
                                <button onClick={() => setConfirmDelete(true)} title="Delete (admin)"
                                    className="w-7 h-7 flex items-center justify-center rounded-lg text-surface-400 hover:text-danger hover:bg-danger/10 transition-colors"
                                    aria-label="Delete">
                                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>
                                    </svg>
                                </button>
                            )}
                        </div>
                    )}
                </div>
                {Object.keys(message.reactions ?? {}).length > 0 && (
                    /* On the bubble's bottom edge, overlapping it by a few px, as
                       WhatsApp places reactions — not a separate row beneath. */
                    <div className={clsx("flex flex-wrap gap-0.5 -mt-2 z-[1]", isOwn ? "mr-1.5" : "ml-1.5")}>
                        {Object.entries(message.reactions).map(([emoji, users]) => (
                            <button key={emoji} onClick={() => reactMutation.mutate(emoji)}
                                aria-label={`${emoji} ${users.length} ${users.length === 1 ? "reaction" : "reactions"}`}
                                aria-pressed={users.includes(currentUserId ?? -1)}
                                className={clsx("flex items-center gap-0.5 px-1.5 py-px rounded-full text-[11px] leading-[16px] border shadow-[0_1px_1px_rgba(0,0,0,0.08)] transition-all active:scale-95",
                                    users.includes(currentUserId ?? -1)
                                        ? "bg-white border-brand-300 text-brand-700"
                                        : "bg-white border-surface-200 text-surface-600 hover:border-brand-300")}>
                                {emoji}{users.length > 1 && <span className="font-semibold tabular-nums">{users.length}</span>}
                            </button>
                        ))}
                    </div>
                )}
            </div>
            {sheet && (
                /* The long-press sheet: reactions on top, then what you can do to
                   this message. One sheet, reachable with a thumb. */
                <div className="fixed inset-0 z-50 flex items-end bg-black/30 sm:hidden"
                    onClick={() => setSheet(false)} role="dialog" aria-modal="true" aria-label="Message actions">
                    <div className="w-full bg-white rounded-t-[20px] shadow-[0_-8px_30px_rgba(0,0,0,0.2)] px-3 pt-2"
                        style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom, 0px))" }}
                        onClick={e => e.stopPropagation()}>
                        <div className="mx-auto w-9 h-1 rounded-full bg-surface-200 mb-2" aria-hidden="true" />
                        <div className="flex justify-around py-1.5 border-b border-surface-100 mb-1">
                            {["👍","❤️","😄","🎉","🙏"].map(e => (
                                <button key={e} onClick={() => { reactMutation.mutate(e); setSheet(false); }} aria-label={`React ${e}`}
                                    className={clsx("w-11 h-11 rounded-full text-2xl flex items-center justify-center active:scale-125 transition-transform",
                                        (message.reactions?.[e] ?? []).includes(currentUserId ?? -1) && "bg-brand-50")}>{e}</button>
                            ))}
                        </div>
                        {([
                            { label: "Reply", icon: "M3 10h10a8 8 0 018 8v2M3 10l6 6M3 10l6-6", run: () => onReply(message) },
                            { label: "Copy", icon: "M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2M10 20h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z",
                              run: () => { try { void navigator.clipboard.writeText(stripMarkdown(message.body)); } catch { /* nothing to paste from */ } } },
                            { label: "Translate", icon: "M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129", run: () => translateMutation.mutate("sw") },
                            { label: "Forward to a space", icon: "M21 10H11a8 8 0 00-8 8v2M21 10l-6 6M21 10l-6-6", run: () => setForwardOpen(true) },
                            ...(canEdit ? [{ label: "Edit", icon: "M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z", run: beginEdit }] : []),
                            ...((isOwn || isAdmin) ? [{ label: "Delete", icon: "M3 6h18M19 6l-1 14H6L5 6M10 11v6M14 11v6", run: () => setConfirmDelete(true), danger: true }] : []),
                        ] as { label: string; icon: string; run: () => void; danger?: boolean }[]).map(a => (
                            <button key={a.label} onClick={() => { setSheet(false); a.run(); }}
                                className={clsx("w-full flex items-center gap-3 px-2 py-3 rounded-xl text-[15px] active:bg-surface-50", a.danger ? "text-danger" : "text-surface-800")}>
                                <svg className="w-5 h-5 shrink-0 opacity-70" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d={a.icon}/>
                                </svg>
                                {a.label}
                            </button>
                        ))}
                    </div>
                </div>
            )}
            {translation && (
                /* The translation of this one message, with Kiswahili and English a
                   tap apart. A sheet on a phone, a card on a desk. */
                <div className="fixed inset-0 z-50 flex items-end sm:items-center sm:justify-center bg-black/30" onClick={() => setTranslation(null)} role="dialog" aria-modal="true" aria-label="Translation">
                    <div className="w-full sm:w-[420px] bg-white rounded-t-[20px] sm:rounded-2xl shadow-2xl px-4 pt-3 sm:p-5" style={{ paddingBottom: "max(16px, env(safe-area-inset-bottom, 0px))" }} onClick={e => e.stopPropagation()}>
                        <div className="flex items-center gap-2 mb-2">
                            <span className="text-sm font-bold text-surface-900">✦ Translation</span>
                            <button onClick={() => translateMutation.mutate(translation.lang === "sw" ? "en" : "sw")} className="ml-auto px-2.5 py-1 rounded-full text-2xs font-bold text-surface-600 border border-surface-200 hover:bg-surface-50">
                                {translation.lang === "sw" ? "Kiswahili · en" : "English · sw"}
                            </button>
                            <button onClick={() => setTranslation(null)} aria-label="Close" className="w-7 h-7 rounded-full text-surface-400 hover:bg-surface-100">✕</button>
                        </div>
                        <p className="text-xs text-surface-500 line-clamp-2 mb-2">{stripMarkdown(message.body)}</p>
                        {translation.error ? <p className="text-sm text-danger">{translation.error}</p>
                            : translation.text === null ? <p className="text-sm text-surface-400" aria-live="polite">Translating…</p>
                            : <p className="text-[15px] text-surface-900 whitespace-pre-wrap select-text">{translation.text}</p>}
                        {translation.text && (
                            <button onClick={() => { try { void navigator.clipboard.writeText(translation.text!); } catch { /* shown to select */ } }}
                                className="mt-3 px-4 py-1.5 rounded-full text-xs font-bold bg-brand-500 text-white hover:bg-brand-600">Copy</button>
                        )}
                    </div>
                </div>
            )}
            {forwardOpen && (
                <ForwardModal channelId={channelId} messageId={message.id} onClose={() => setForwardOpen(false)} />
            )}
            {confirmDelete && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
                    onMouseDown={e => { if (e.target === e.currentTarget) setConfirmDelete(false); }}>
                    <div className="bg-white rounded-2xl shadow-2xl p-5 w-72 flex flex-col gap-4">
                        <p className="text-sm font-semibold text-surface-900">Delete this message?</p>
                        <p className="text-xs text-surface-500">This action cannot be undone.</p>
                        <div className="flex gap-2 mt-1">
                            <button onClick={() => setConfirmDelete(false)}
                                className="btn-secondary flex-1 text-xs">Cancel</button>
                            <button onClick={() => { setConfirmDelete(false); deleteMutation.mutate(); }}
                                disabled={deleteMutation.isPending}
                                className="flex-1 text-xs py-2 rounded-lg bg-danger text-white font-semibold hover:bg-danger/90 disabled:opacity-50 transition-colors"
                                aria-label="Delete">
                                {deleteMutation.isPending ? "Deleting…" : "Delete"}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// ─── Info panel (desk) ────────────────────────────────────────────────────────

function InfoPanel({ channel, orderCtx, onlineIds, messages, isSpace, onClose, onSettings, draftRef, insertRef }: {
    channel: Channel; orderCtx: ReturnType<typeof useOrderContext>; onlineIds: number[]; messages: ChannelMessage[];
    isSpace: boolean; onClose: () => void; onSettings: () => void;
    draftRef: React.MutableRefObject<string>; insertRef: React.MutableRefObject<((t: string) => void) | null>;
}) {
    const navigate = useNavigate();
    const isDm     = channel.type === "dm";
    const members  = Array.isArray(channel.members) ? (channel.members as ChannelUser[]) : [];
    // Media, files and links from the messages already loaded — what you can
    // scroll to is what you can browse here.
    const images: { url: string; name: string }[] = [];
    const files:  { url: string; name: string }[] = [];
    const links:  string[] = [];
    messages.forEach(m => {
        if (m.type === "system") return;
        const parsed = parseBody(m.body);
        images.push(...parsed.images); files.push(...parsed.files);
        (parsed.textContent.match(/https?:\/\/[^\s)]+/g) ?? []).forEach(l => links.push(l));
    });
    const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
        <div className="bg-white border-y border-surface-200 px-4 py-3 mt-2.5">
            <h4 className="text-2xs font-bold uppercase tracking-wider text-surface-500 mb-2">{title}</h4>
            {children}
        </div>
    );
    return (
        <aside className="hidden sm:flex flex-col w-[300px] shrink-0 border-l border-surface-200 bg-surface-50 overflow-y-auto" aria-label="Conversation info">
            <div className="flex items-center justify-between px-4 py-3 bg-white border-b border-surface-200 sticky top-0 z-10">
                <span className="text-sm font-bold text-surface-900">{isDm ? "Contact info" : orderCtx ? "Order thread" : "Space info"}</span>
                <button onClick={onClose} aria-label="Close info" className="w-7 h-7 rounded-full text-surface-400 hover:bg-surface-100">✕</button>
            </div>
            <div className="flex flex-col items-center text-center gap-1.5 px-4 py-5 bg-white">
                {isDm
                    ? <Avatar initials={initialsOf(channel.name)} name={channel.name} size="md" />
                    : <div className={clsx("w-16 h-16 rounded-2xl flex items-center justify-center text-2xl", orderCtx ? "bg-brand-50 text-brand-600" : "bg-surface-800 text-white")}>{orderCtx ? (orderCtx.type === "production_order" ? "⚙" : "🧵") : "#"}</div>}
                <p className="text-[15px] font-bold text-surface-900 mt-1">{orderCtx?.title ?? channel.name}</p>
                <p className="text-xs text-surface-500">
                    {isDm ? (onlineIds.length > 0 ? "online" : "offline")
                        : `${members.length} member${members.length !== 1 ? "s" : ""}${onlineIds.length > 0 ? ` · ${onlineIds.length} online` : ""}`}
                </p>
                {channel.description && <p className="text-xs text-surface-500 mt-1">{channel.description}</p>}
            </div>

            {orderCtx && (
                <Section title="Order in this thread">
                    <p className="font-mono text-sm font-semibold text-brand-700">{orderCtx.orderNumber}</p>
                    <dl className="mt-1.5 text-xs text-surface-600 space-y-1">
                        {orderCtx.customer && <div className="flex justify-between gap-2"><dt>Customer</dt><dd className="font-semibold text-surface-900 text-right">{orderCtx.customer}</dd></div>}
                        {orderCtx.currentStage && <div className="flex justify-between gap-2"><dt>Stage</dt><dd className="font-semibold text-surface-900 text-right">{orderCtx.currentStage}{orderCtx.completion != null ? ` · ${orderCtx.completion}%` : ""}</dd></div>}
                        {orderCtx.dueDate && <div className="flex justify-between gap-2"><dt>Due</dt><dd className={clsx("font-semibold text-right", fmtDueDate(orderCtx.dueDate).cls)}>{fmtDueDate(orderCtx.dueDate).label}</dd></div>}
                        {orderCtx.priority && orderCtx.priority !== "normal" && <div className="flex justify-between gap-2"><dt>Priority</dt><dd className={clsx("font-bold uppercase", PRIORITY_COLOURS[orderCtx.priority])}>{orderCtx.priority}</dd></div>}
                        {orderCtx.status && <div className="flex justify-between gap-2"><dt>Status</dt><dd className="font-semibold text-surface-900">{orderCtx.status.replace(/_/g, " ")}</dd></div>}
                    </dl>
                    <button onClick={() => navigate(orderCtx.type === "production_order" ? `/production/orders/${channel.context_id}` : `/sales/orders/${channel.context_id}`)}
                        className="mt-2.5 w-full text-xs font-bold text-brand-700 bg-brand-50 hover:bg-brand-100 rounded-lg py-1.5">Open order</button>
                </Section>
            )}

            <Section title="Assist">
                <AssistSheet variant="panel" open channelId={channel.id} hasOrder={!!channel.context_type}
                    draft={() => draftRef.current} onClose={() => undefined}
                    onInsert={t => insertRef.current?.(t)} />
            </Section>

            <Section title={`Media, files and links · ${images.length + files.length + links.length}`}>
                {images.length > 0 && (
                    <div className="grid grid-cols-3 gap-1.5 mb-2">
                        {images.slice(-9).map((im, i) => <div key={i} className="aspect-square overflow-hidden rounded-lg bg-surface-100 [&_img]:w-full [&_img]:h-full [&_img]:object-cover"><AuthImage url={im.url} alt={im.name} isOwn={false} grid /></div>)}
                    </div>
                )}
                {files.slice(-6).map((f, i) => <div key={i} className="mb-1.5"><AuthFileLink url={f.url} name={f.name} isOwn={false} /></div>)}
                {links.slice(-6).map((l, i) => <a key={i} href={l} target="_blank" rel="noreferrer" className="block text-xs text-info-dark truncate hover:underline">{l}</a>)}
                {images.length + files.length + links.length === 0 && <p className="text-xs text-surface-400">Nothing shared yet.</p>}
            </Section>

            {!isDm && (
                <Section title={`Members · ${members.length}`}>
                    {members.map(m => (
                        <div key={m.id} className="flex items-center gap-2 py-1 text-xs">
                            <Avatar initials={m.initials} name={m.name} size="xs" />
                            <span className="text-surface-800 truncate">{m.name}</span>
                            <span className="ml-auto text-surface-400">{onlineIds.includes(m.id) ? "online" : m.role === "admin" ? "admin" : ""}</span>
                        </div>
                    ))}
                    {isSpace && !channel.context_type && (
                        <button onClick={onSettings} className="mt-2 w-full text-xs font-bold text-surface-700 bg-surface-100 hover:bg-surface-200 rounded-lg py-1.5">Space settings</button>
                    )}
                </Section>
            )}
            <div className="h-4" />
        </aside>
    );
}

// ─── Live order context for context-scoped channels ─────────────────────────
//
// Fetches real-time order data for the channel header and sidebar so context
// is always fresh regardless of when the channel was first created.

function useOrderContext(channel: Channel) {
    const isProd  = channel.context_type === "production_order";
    const isOrder = channel.context_type === "order";
    const id      = channel.context_id;

    const { data: prodData } = useQuery({
        queryKey: ["comms-prod-context", id],
        queryFn: () => get<{ order: any }>(`/v1/admin/production-orders/${id}`),
        enabled: isProd && !!id,
        staleTime: 60_000,
    });

    const { data: orderData } = useQuery({
        queryKey: ["comms-order-context", id],
        queryFn: () => get<{ order: any }>(`/v1/admin/orders/${id}`),
        enabled: isOrder && !!id,
        staleTime: 60_000,
    });

    if (isProd && prodData) {
        const o = (prodData as any).order;
        return {
            type:        "production_order" as const,
            orderNumber: o.order_number,
            title:       o.product_name,
            status:      o.status,
            priority:    o.priority,
            dueDate:     o.due_date,
            customer:    o.customer ? `${o.customer.first_name} ${o.customer.last_name}` : null,
            isCustomer:  !!o.customer_order_id,
            completion:  o.completion_percentage,
            currentStage: o.current_stage,
        };
    }

    if (isOrder && orderData) {
        const o = (orderData as any).order ?? (orderData as any);
        // OrderController::show returns customer_name as a pre-joined string,
        // not customer_first_name / customer_last_name separately.
        const customerName = o.customer_name ?? (
            o.customer_first_name
                ? `${o.customer_first_name} ${o.customer_last_name ?? ""}`.trim()
                : null
        );
        return {
            type:        "order" as const,
            orderNumber: o.order_number,
            title:       customerName,
            status:      o.status,
            priority:    null,
            dueDate:     null,
            customer:    customerName,
            isCustomer:  false,
            completion:  null,
            currentStage: o.payment_status ?? null,
        };
    }

    return null;
}

// Status colour map (shared for production orders in the header)
const PROD_STATUS_COLOURS: Record<string, { text: string; bg: string }> = {
    draft:       { text: "text-surface-500",  bg: "bg-surface-100" },
    pending:     { text: "text-amber-700",    bg: "bg-amber-50"    },
    in_progress: { text: "text-brand-700",    bg: "bg-brand-50"    },
    on_hold:     { text: "text-brand-700",   bg: "bg-brand-50"   },
    qc_pending:  { text: "text-accent-700",   bg: "bg-accent-50"   },
    qc_passed:   { text: "text-success-700",  bg: "bg-success-50"  },
    qc_failed:   { text: "text-danger-700",      bg: "bg-danger-50"      },
    completed:   { text: "text-success-700",  bg: "bg-success-100" },
    cancelled:   { text: "text-surface-400",  bg: "bg-surface-100" },
    processing:  { text: "text-brand-700",    bg: "bg-brand-50"    },
    shipped:     { text: "text-info-700",     bg: "bg-info-50"     },
    delivered:   { text: "text-success-900",  bg: "bg-success-200" },
};

const PRIORITY_COLOURS: Record<string, string> = {
    low:    "text-surface-400",
    normal: "text-brand-600",
    high:   "text-warning-dark",
    urgent: "text-danger",
};

function fmtDueDate(iso: string): { label: string; cls: string } {
    const days = Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
    const date = new Date(iso).toLocaleDateString("en-KE", { day: "2-digit", month: "short", year: "numeric" });
    // Colour signals health at a glance: red past due, amber closing in,
    // green when there's comfortable runway.
    if (days < 0)   return { label: `${date} · ${Math.abs(days)}d overdue`, cls: "text-danger font-semibold" };
    if (days === 0) return { label: `${date} · due today`,                  cls: "text-warning-dark font-semibold" };
    if (days <= 3)  return { label: `${date} · in ${days}d`,                cls: "text-warning-dark font-medium" };
    return { label: date, cls: "text-success-600 font-medium" };
}

// ─── Space settings panel ─────────────────────────────────────────────────────

function SpaceSettings({ channel, currentUserId, onClose }: {
    channel: Channel; currentUserId?: number; onClose: () => void;
}) {
    const qc = useQueryClient();
    const [name, setName]         = useState(channel.name);
    const [desc, setDesc]         = useState(channel.description ?? "");
    const [isPrivate, setIsPrivate] = useState(channel.is_private);
    const [addOpen, setAddOpen]   = useState(false);
    const [newMembers, setNewMembers] = useState<MentionUser[]>([]);
    const [confirmArchive, setConfirmArchive] = useState(false);
    const [confirmRemove, setConfirmRemove]   = useState<ChannelUser | null>(null);

    const members = Array.isArray(channel.members) ? (channel.members as ChannelUser[]) : [];

    const updateMutation = useMutation({
        mutationFn: () => channelApi.update(channel.id, { name, description: desc }),
        onSuccess: () => qc.invalidateQueries({ queryKey: ["channels"] }),
    });

    const addMembersMutation = useMutation({
        mutationFn: async () => {
            for (const u of newMembers) await channelApi.addMember(channel.id, u.id);
        },
        onSuccess: () => {
            setNewMembers([]); setAddOpen(false);
            qc.invalidateQueries({ queryKey: ["channels"] });
            qc.invalidateQueries({ queryKey: ["channel-detail", channel.id] });
        },
    });

    const removeMutation = useMutation({
        mutationFn: (uid: number) => channelApi.removeMember(channel.id, uid),
        onSuccess: () => qc.invalidateQueries({ queryKey: ["channel-detail", channel.id] }),
    });

    const archiveMutation = useMutation({
        mutationFn: () => channelApi.delete(channel.id),
        onSuccess: () => { qc.invalidateQueries({ queryKey: ["channels"] }); onClose(); },
    });

    const existingIds = members.map(m => m.id);

    return (
        <div className="w-72 shrink-0 border-l border-line bg-white flex flex-col overflow-y-auto">
            <div className="flex items-center justify-between px-4 py-3.5 border-b border-line shrink-0">
                <h3 className="text-sm font-bold text-surface-900">Space Settings</h3>
                <button onClick={onClose} className="text-surface-400 hover:text-surface-700 p-1 rounded transition-colors"
aria-label="Close">
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                    </svg>
                </button>
            </div>

            <div className="p-4 space-y-5 flex-1 overflow-y-auto">
                {/* Name & description */}
                <div className="space-y-3">
                    <div>
                        <label className="label text-xs">Space name</label>
                        <input className="input" value={name} onChange={e => setName(e.target.value)} maxLength={80} />
                    </div>
                    <div>
                        <label className="label text-xs">Description</label>
                        <textarea className="input resize-none" rows={2} value={desc} onChange={e => setDesc(e.target.value)} maxLength={500} />
                    </div>
                    <button onClick={() => updateMutation.mutate()} disabled={updateMutation.isPending || !name.trim()}
                        className="btn-primary w-full text-xs">
                        {updateMutation.isPending ? "Saving…" : "Save changes"}
                    </button>
                </div>

                {/* Privacy */}
                <div className={clsx("flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-colors",
                    isPrivate ? "border-amber-300 bg-amber-50" : "border-surface-200 bg-surface-50")}
                    onClick={() => {
                        const next = !isPrivate;
                        setIsPrivate(next);
                        channelApi.update(channel.id, { is_private: next })
                            .then(() => qc.invalidateQueries({ queryKey: ["channels"] }))
                            .catch(() => setIsPrivate(isPrivate)); // rollback on error
                    }}>
                    <div className={clsx("w-8 h-8 rounded-lg flex items-center justify-center shrink-0",
                        isPrivate ? "bg-amber-100 text-amber-600" : "bg-white text-surface-400")}>
                        {isPrivate
                            ? <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>
                            : <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 010 20M12 2a15.3 15.3 0 000 20"/></svg>
                        }
                    </div>
                    <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold text-surface-800">{isPrivate ? "Private - marked with a lock" : "Standard - marked with #"}</p>
                        <p className="text-2xs text-surface-400 mt-0.5">
                            Only the people added to a space can see it, either way.
                        </p>
                    </div>
                    <div className={clsx("relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors mt-0.5",
                        isPrivate ? "bg-amber-400" : "bg-surface-200")}>
                        <span className={clsx("inline-block h-4 w-4 rounded-full bg-white shadow transition-transform", isPrivate ? "translate-x-4" : "translate-x-0")} />
                    </div>
                </div>

                {/* Members */}
                <div>
                    <div className="flex items-center justify-between mb-2">
                        <p className="text-xs font-semibold text-surface-700">Members ({members.length})</p>
                        <button onClick={() => setAddOpen(v => !v)} className="text-2xs text-brand-600 hover:underline font-semibold">
                            + Add members
                        </button>
                    </div>

                    {addOpen && (
                        <div className="mb-3 p-3 bg-surface-50 rounded-xl border border-surface-200">
                            <MemberPicker
                                selected={newMembers}
                                onToggle={u => setNewMembers(prev => prev.some(p => p.id === u.id) ? prev.filter(p => p.id !== u.id) : [...prev, u])}
                                excludeIds={existingIds}
                                label="Select members"
                            />
                            <div className="flex gap-2 mt-3">
                                <button onClick={() => { setAddOpen(false); setNewMembers([]); }} className="btn-secondary flex-1 text-xs">Cancel</button>
                                <button onClick={() => addMembersMutation.mutate()} disabled={!newMembers.length || addMembersMutation.isPending}
                                    className="btn-primary flex-1 text-xs">
                                    {addMembersMutation.isPending ? "Adding…" : `Add ${newMembers.length || ""}`}
                                </button>
                            </div>
                        </div>
                    )}

                    <div className="space-y-0.5">
                        {members.map(m => (
                            <div key={m.id} className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-surface-50 group/member">
                                <Avatar initials={m.initials} name={m.name} size="xs" />
                                <div className="flex-1 min-w-0">
                                    <p className="text-xs font-medium text-surface-800 truncate">{m.name}</p>
                                    {m.role === "admin" && <span className="text-2xs text-brand-600 font-semibold">admin</span>}
                                </div>
                                {m.id !== currentUserId && (
                                    <button onClick={() => setConfirmRemove(m)}
                                        className="opacity-0 group-hover/member:opacity-100 text-surface-400 hover:text-danger transition-all p-1 rounded"
                                        aria-label="Remove member">
                                        <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                                        </svg>
                                    </button>
                                )}
                            </div>
                        ))}
                    </div>
                </div>

                {/* Archive */}
                <div className="border border-danger/20 rounded-xl p-3">
                    <p className="text-xs font-semibold text-danger mb-1">Danger zone</p>
                    <p className="text-2xs text-surface-400 mb-2">Archiving hides this space from all members. Messages are preserved.</p>
                    <button onClick={() => setConfirmArchive(true)}
                        disabled={archiveMutation.isPending}
                        className="w-full text-xs py-1.5 rounded-lg border border-danger/30 text-danger hover:bg-danger/5 transition-colors">
                        {archiveMutation.isPending ? "Archiving…" : "Archive space"}
                    </button>
                </div>
            </div>

            {/* ── Archive confirmation modal ── */}
            {confirmArchive && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
                    onMouseDown={e => { if (e.target === e.currentTarget) setConfirmArchive(false); }}>
                    <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 flex flex-col gap-4">
                        <div className="flex items-start gap-3">
                            <div className="w-10 h-10 rounded-full bg-danger/10 flex items-center justify-center shrink-0">
                                <svg className="w-5 h-5 text-danger" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8l1 12a2 2 0 002 2h8a2 2 0 002-2L19 8M10 12v4M14 12v4"/>
                                </svg>
                            </div>
                            <div>
                                <h3 className="text-sm font-bold text-surface-900">Archive this space?</h3>
                                <p className="text-xs text-surface-500 mt-1">
                                    <span className="font-semibold text-surface-700">{channel.name}</span> will be hidden from all members.
                                    All messages are preserved and can be restored by an admin.
                                </p>
                            </div>
                        </div>
                        <div className="flex gap-2 pt-1">
                            <button onClick={() => setConfirmArchive(false)}
                                className="btn-secondary flex-1 text-sm">
                                Cancel
                            </button>
                            <button
                                onClick={() => { setConfirmArchive(false); archiveMutation.mutate(); }}
                                disabled={archiveMutation.isPending}
                                className="flex-1 text-sm py-2 rounded-xl bg-danger text-white font-semibold hover:bg-danger/90 disabled:opacity-50 transition-colors">
                                {archiveMutation.isPending ? "Archiving…" : "Archive space"}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ── Remove member confirmation modal ── */}
            {confirmRemove && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
                    onMouseDown={e => { if (e.target === e.currentTarget) setConfirmRemove(null); }}>
                    <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 flex flex-col gap-4">
                        <div className="flex items-start gap-3">
                            <div className="w-10 h-10 rounded-full bg-danger/10 flex items-center justify-center shrink-0">
                                <svg className="w-5 h-5 text-danger" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M13 7a4 4 0 11-8 0 4 4 0 018 0zM9 14a6 6 0 00-6 6v1h12v-1a6 6 0 00-6-6zM21 12h-6"/>
                                </svg>
                            </div>
                            <div>
                                <h3 className="text-sm font-bold text-surface-900">Remove member?</h3>
                                <p className="text-xs text-surface-500 mt-1">
                                    <span className="font-semibold text-surface-700">{confirmRemove.name}</span> will lose access to{" "}
                                    <span className="font-semibold text-surface-700">{channel.name}</span> and won't receive new messages.
                                </p>
                            </div>
                        </div>
                        <div className="flex gap-2 pt-1">
                            <button onClick={() => setConfirmRemove(null)}
                                className="btn-secondary flex-1 text-sm">
                                Cancel
                            </button>
                            <button
                                onClick={() => { const id = confirmRemove.id; setConfirmRemove(null); removeMutation.mutate(id); }}
                                disabled={removeMutation.isPending}
                                className="flex-1 text-sm py-2 rounded-xl bg-danger text-white font-semibold hover:bg-danger/90 disabled:opacity-50 transition-colors">
                                {removeMutation.isPending ? "Removing…" : "Remove member"}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// ─── Channel view ─────────────────────────────────────────────────────────────

function ChannelView({ channel, onOpenSidebar }: { channel: Channel; onOpenSidebar: () => void }) {
    const { user }   = useAuthStore();
    const qc         = useQueryClient();
    const navigate   = useNavigate();
    // Remounted per conversation (keyed in CommsHub), so a revisited thread
    // seeds from its own cached page instead of flashing "No messages yet" —
    // or, as before the key, the PREVIOUS person's messages under this name.
    const cached = qc.getQueryData<Awaited<ReturnType<typeof channelApi.messages>>>(["channel-messages", channel.id]);
    const [messages, setMessages]       = useState<ChannelMessage[]>(() => cached?.messages ?? []);
    const [hasMore, setHasMore]         = useState(() => cached?.has_more ?? false);
    // Every member's read pointer — the whole read-receipt state. A message is
    // read by a member exactly when their pointer ≥ its id.
    const [reads, setReads]             = useState<ChannelRead[]>(() => cached?.reads ?? []);
    const [replyTo, setReplyTo]         = useState<ChannelMessage | null>(null);
    const [typing, setTyping]           = useState<string[]>([]);
    const [onlineIds, setOnlineIds]     = useState<number[]>([]);
    const [showSettings, setShowSettings] = useState(false);
    // Desk (WhatsApp Web's shape, owner 23 Oct 2026): the info panel on the
    // right, search in chat under the header, ↑ to edit your last message,
    // files dropped on the thread, Escape closing what is open.
    const [panel, setPanel]           = useState(false);
    const [search, setSearch]         = useState<string | null>(null);
    const [matchIdx, setMatchIdx]     = useState(0);
    const [editId, setEditId]         = useState<number | null>(null);
    const [dropped, setDropped]       = useState<File[] | null>(null);
    const [dragging, setDragging]     = useState(false);
    const draftRef  = useRef("");
    const insertRef = useRef<((t: string) => void) | null>(null);
    // The thread pane scrolls via its own scrollTop, NEVER scrollIntoView:
    // scrollIntoView also scrolls the window, and on iOS that pan is what
    // wrecked the whole layout the moment the composer was focused.
    const scrollAreaRef = useRef<HTMLDivElement>(null);
    // Is the reader at the newest message? Only then do we follow new messages
    // and growing content down — someone scrolled up reading history is left
    // exactly where they are.
    const pinnedRef  = useRef(true);
    const lastTopRef = useRef(0);
    const landedRef  = useRef(false);   // opened on the newest message yet?
    const scrollToBottom = useCallback((smooth = true) => {
        const el = scrollAreaRef.current;
        pinnedRef.current = true;       // asking for the bottom means staying there
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    }, []);
    // Only an UPWARD move unpins. A smooth scroll heading down passes through
    // positions short of the bottom, and must not talk itself out of arriving.
    const onThreadScroll = useCallback(() => {
        const el = scrollAreaRef.current;
        if (!el) return;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) pinnedRef.current = true;
        else if (el.scrollTop < lastTopRef.current) pinnedRef.current = false;
        lastTopRef.current = el.scrollTop;
    }, []);
    // One observer, two things it watches: the CONTENT, because screenshots
    // decode after the text and push the newest message back down (a 128px
    // placeholder becomes a 208px image); and the PANE, because the phone
    // keyboard shrinks it from below.
    const roRef       = useRef<ResizeObserver | null>(null);
    const contentNode = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        if (typeof ResizeObserver === "undefined") return;
        const ro = new ResizeObserver(() => {
            const el = scrollAreaRef.current;
            if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
        });
        roRef.current = ro;
        if (scrollAreaRef.current) ro.observe(scrollAreaRef.current);
        if (contentNode.current) ro.observe(contentNode.current);
        return () => { ro.disconnect(); roRef.current = null; };
    }, []);
    const contentRef = useCallback((node: HTMLDivElement | null) => {
        if (contentNode.current && roRef.current) roRef.current.unobserve(contentNode.current);
        contentNode.current = node;
        if (node && roRef.current) roRef.current.observe(node);
    }, []);
    // "Load earlier messages" keeps your place: the page that arrives is ABOVE.
    const restoreRef = useRef<{ h: number; t: number } | null>(null);
    const timers     = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
    // Live order data for context channels — always fresh, never stale from creation time
    const orderCtx   = useOrderContext(channel);

    // Load detail for settings panel AND for @mention membership guard.
    // Always enabled so channelMemberIds is populated before the user types @.
    const { data: detail } = useQuery({
        queryKey: ["channel-detail", channel.id],
        queryFn: () => channelApi.get(channel.id),
        staleTime: 60_000,
    });
    const channelFull = detail?.channel ?? channel;

    // Build a Set of member IDs for O(1) lookup in the mention guard.
    const channelMemberIds = new Set(
        Array.isArray(channelFull.members)
            ? (channelFull.members as ChannelUser[]).map(m => m.id)
            : []
    );

    const { isLoading } = useQuery({
        queryKey: ["channel-messages", channel.id],
        queryFn: async () => {
            const data = await channelApi.messages(channel.id);
            setMessages(data.messages);
            setHasMore(data.has_more);
            setReads(data.reads ?? []);
            return data;
        },
        staleTime: 0,
    });

    // This conversation is on screen: it gets no floating notice, and reading
    // it clears its notice on every tab and device.
    const setActiveChannel = useActiveChannel(s => s.set);
    // How many messages were unread when I opened this conversation: the
    // first of them gets a "New messages" line, so I see where I left off
    // even though opening reads them all.
    const unreadAtOpen = useRef(channel.unread_count ?? 0);
    useEffect(() => { setActiveChannel(channel.id); return () => setActiveChannel(null); }, [channel.id]);
    const readHere = useCallback(() => {
        channelApi.markRead(channel.id)
            .then(() => { refreshAttention(qc); announceAttention(); })
            .catch(() => {});
    }, [channel.id]);

    useEffect(() => {
        // Live updates are a bonus over the polls: a socket that cannot start
        // must not take the conversation down with it.
        let liveConnection: ReturnType<typeof getEcho> | null = null;
        try {
            liveConnection = getEcho();
            subscribeToChannel(channel.id, msg => {
                setMessages(prev => { const m2 = msg as unknown as ChannelMessage; return prev.some(m => String(m.id) === String(m2.id)) ? prev : [...prev, m2]; });
                // Reading is being HERE when it lands: advance my pointer so the
                // sender's tick goes green now, not on my next visit. Skip when the
                // tab is hidden — a background tab has read nothing.
                const m2 = msg as unknown as ChannelMessage;
                if (m2.user?.id !== user?.id && document.visibilityState === "visible") {
                    readHere();
                }
            });

            // Tick flips from everyone else (and my own other devices).
            subscribeToRead(channel.id, ({ user_id, last_read_message_id }) => {
                setReads(prev => {
                    const known = prev.some(r => r.user_id === user_id);
                    if (!known) {
                        // Member joined after the thread loaded — name arrives with
                        // the next full fetch; the pointer must not be dropped.
                        return [...prev, { user_id, name: "", last_read_message_id }];
                    }
                    return prev.map(r => r.user_id === user_id
                        ? { ...r, last_read_message_id: Math.max(r.last_read_message_id ?? 0, last_read_message_id) }
                        : r);
                });
            });

            // Reaction updates: patch only the reactions field of the affected message.
            // This fires for every channel member, including the reactor themselves
            // (server-confirmed state), so it naturally syncs all open tabs/windows.
            subscribeToReaction(channel.id, ({ message_id, reactions }) => {
                setMessages(prev =>
                    prev.map(m => m.id === message_id ? { ...m, reactions } : m)
                );
            });

            joinPresenceChannel(channel.id, {
                onHere:    ms  => setOnlineIds((ms as any[]).map(m => m.id)),
                onJoining: m   => setOnlineIds(prev => [...prev, (m as any).id]),
                onLeaving: m   => setOnlineIds(prev => prev.filter(id => id !== (m as any).id)),
                onTyping:  m   => {
                    const name = (m as any).name;
                    setTyping(prev => prev.includes(name) ? prev : [...prev, name]);
                    clearTimeout(timers.current[name]);
                    timers.current[name] = setTimeout(() => setTyping(prev => prev.filter(n => n !== name)), 2500);
                },
            });
        } catch (e) {
            console.warn("Live updates unavailable in this conversation.", e);
        }
        readHere();
        // Coming back to a hidden tab with this thread open reads what landed meanwhile.
        const onVisible = () => { if (document.visibilityState === "visible") readHere(); };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            document.removeEventListener("visibilitychange", onVisible);
            leaveEchoChannels(liveConnection, [`channel.${channel.id}`, `presence.channel.${channel.id}`]);
        };
    }, [channel.id]);

    // Open on the NEWEST message — once, the first time the messages are
    // actually on screen. This used to fire on messages.length, but setMessages
    // runs INSIDE the query function, so the count changed while the pane was
    // still showing "Loading…": the jump was spent on an empty pane and never
    // repeated when the messages appeared.
    useLayoutEffect(() => {
        if (landedRef.current || isLoading || messages.length === 0) return;
        landedRef.current = true;
        scrollToBottom(false);
    }, [isLoading, messages.length, scrollToBottom]);

    // A message arriving at the END. Keyed on the last id, not the count, so
    // loading OLDER messages above does not throw the reader to the bottom.
    const lastId = messages.length ? String(messages[messages.length - 1].id) : "";
    useEffect(() => {
        if (!landedRef.current || !lastId) return;
        if (pinnedRef.current) scrollToBottom(true);
    }, [lastId, scrollToBottom]);

    // After an older page lands above, put the reader back on the message they
    // were looking at, before the browser paints the jump.
    const firstId = messages.length ? String(messages[0].id) : "";
    useLayoutEffect(() => {
        const r = restoreRef.current, el = scrollAreaRef.current;
        if (!r || !el) return;
        restoreRef.current = null;
        el.scrollTop = el.scrollHeight - r.h + r.t;
    }, [firstId]);

    const isSpace      = channel.type === "space";
    const memberCount  = typeof channel.members === "number" ? channel.members : (channel.members as ChannelUser[]).length;
    const grouped      = groupByDate(messages);

    // Ticks for MY messages: which other members' pointers have passed each
    // one. Everyone else's messages carry no ticks — receipts answer "have
    // they seen what I sent", nothing more.
    const ticksFor = (m: ChannelMessage): React.ReactNode => {
        if (m.type === "system" || !user?.id || m.user?.id !== user.id) return undefined;
        const others = reads.filter(r => r.user_id !== user.id);
        if (others.length === 0) return undefined;
        const readers = others
            .filter(r => (r.last_read_message_id ?? 0) >= m.id)
            .map(r => r.name || "Someone");
        // Each person this message @mentions: replied, seen, or not yet
        // (accountability per intended recipient, owner 2026-11-02).
        const named = (m.mentions ?? []).map(Number)
            .filter(id => id !== user.id)
            .map(id => reads.find(r => r.user_id === id))
            .filter((r): r is ChannelRead => !!r);
        return (
            <>
                <Ticks readers={readers} others={others.length} />
                {named.length > 0 && <MentionStatus message={m} people={named} />}
            </>
        );
    };

    // Waiting on MY reply here — shown under the header until I reply or mark it handled.
    const { data: attention } = useAttention();
    const waitingHere = attention?.channels.find(c => c.channel_id === channel.id && c.pending_count > 0) ?? null;
    const [handling, setHandling] = useState(false);
    const markHandled = async () => {
        setHandling(true);
        try { await channelApi.acknowledge(channel.id); refreshAttention(qc); announceAttention(); }
        finally { setHandling(false); }
    };

    // Escape closes what is open, innermost first.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            if (search !== null) { setSearch(null); return; }
            if (panel) setPanel(false);
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [search, panel]);

    return (
        <div className="flex h-full overflow-hidden">
            <div className="flex flex-col flex-1 min-w-0 relative"
                onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
                onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
                onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); setDropped(Array.from(e.dataTransfer.files)); } }}>
                {/* Header */}
                <div className="flex items-center gap-2 px-2 sm:px-5 py-2 sm:py-3.5 border-b border-surface-200 bg-white shrink-0">
                    {/* Back button - mobile only. Brand-coloured, as WhatsApp's. */}
                    <button onClick={onOpenSidebar} aria-label="Back to conversations"
                        className="sm:hidden w-10 h-11 -my-1.5 flex items-center justify-center rounded-full text-brand-600 hover:bg-surface-100 transition-colors shrink-0">
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7"/>
                        </svg>
                    </button>
                    {channel.type === "dm" ? (
                        /* The person, not a chat icon: their avatar with a presence dot
                           where the eye already is (WhatsApp 2026 does the same). */
                        <div className="relative shrink-0">
                            <Avatar initials={initialsOf(channel.name)} name={channel.name} size="md" />
                            {onlineIds.length > 0 && (
                                <span className="absolute -right-0.5 -bottom-0.5 w-3 h-3 rounded-full bg-success-500 border-2 border-white" aria-hidden="true" />
                            )}
                        </div>
                    ) : (
                        <div className={clsx("w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold shrink-0",
                            channel.is_private ? "bg-amber-50 text-amber-700" : "bg-brand-50 text-brand-700")}>
                            {channel.is_private ? <LockIcon /> : "#"}
                        </div>
                    )}
                    <div className="flex-1 min-w-0">
                        {orderCtx ? (
                            /* ── Order thread: the name leads; the live order sits in the
                                   context pill under the header (Linen + Signal, 22 Oct 2026). */
                            <div className="flex flex-col min-w-0">
                                <p className="text-[0.9375rem] font-bold text-surface-900 truncate tracking-tight">{orderCtx.title ?? orderCtx.orderNumber}</p>
                                {/* Phone: the order itself, one line under the name (the pill
                                    below is desktop-only). Desk: the kind and the members. */}
                                <p className="sm:hidden text-xs text-surface-500 truncate">
                                    <span className="font-mono font-semibold text-surface-600">{orderCtx.orderNumber}</span>
                                    {orderCtx.currentStage && <> · {orderCtx.currentStage}</>}
                                    {orderCtx.dueDate && <> · {fmtDueDate(orderCtx.dueDate).label}</>}
                                </p>
                                <p className="hidden sm:block text-xs text-surface-400 truncate">
                                    {orderCtx.type === "production_order" ? "Production" : "Order"} · {memberCount} member{memberCount !== 1 ? "s" : ""}{onlineIds.length > 0 ? `, ${onlineIds.length} online` : ""}
                                </p>
                            </div>
                        ) : (
                            /* ── DM or manual space ── */
                            <>
                                <p className="text-[0.9375rem] font-bold text-surface-900 truncate tracking-tight">{channel.name}</p>
                                <p className="text-xs text-surface-400">
                                    {channel.type === "dm"
                                        ? onlineIds.length > 0
                                            ? <span className="text-success-600">Online</span>
                                            : "Offline"
                                        : `${memberCount} member${memberCount !== 1 ? "s" : ""}${onlineIds.length > 0 ? ` · ${onlineIds.length} online` : ""}`
                                    }
                                </p>
                            </>
                        )}
                    </div>
                    {/* Desk: search in chat, Assist (in the info panel), info panel */}
                    <button onClick={() => { setSearch(s => (s === null ? "" : null)); setMatchIdx(0); }} title="Search in chat" aria-label="Search in chat" aria-pressed={search !== null}
                        className={clsx("hidden sm:flex p-2 rounded-lg transition-colors items-center", search !== null ? "bg-surface-100 text-surface-900" : "text-surface-400 hover:bg-surface-100 hover:text-surface-700")}>
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="11" cy="11" r="7"/><path strokeLinecap="round" d="M20 20l-3.5-3.5"/></svg>
                    </button>
                    <button onClick={() => setPanel(true)} title="Assist" aria-label="Assist"
                        className="hidden sm:flex p-2 rounded-lg text-brand-500 hover:bg-brand-50 transition-colors items-center text-base leading-none">✦</button>
                    <button onClick={() => setPanel(v => !v)} title="Info" aria-label="Conversation info" aria-pressed={panel}
                        className={clsx("hidden sm:flex p-2 rounded-lg transition-colors items-center", panel ? "bg-surface-100 text-surface-900" : "text-surface-400 hover:bg-surface-100 hover:text-surface-700")}>
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="9"/><path strokeLinecap="round" d="M12 11v5M12 8h.01"/></svg>
                    </button>
                    {/* Settings cog — only for manually created spaces, not system order threads */}
                    {isSpace && !channel.context_type && (
                        <button onClick={() => setShowSettings(v => !v)} title="Space settings" aria-label="Space settings" aria-expanded={showSettings}
                            className={clsx("p-2 rounded-lg transition-colors", showSettings ? "bg-surface-100 text-surface-900" : "text-surface-400 hover:bg-surface-100 hover:text-surface-700")}>
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                                <circle cx="12" cy="12" r="3"/>
                                <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
                            </svg>
                        </button>
                    )}
                    {/* For context channels: link directly to the order instead */}
                    {isSpace && channel.context_type && channel.context_id && (
                        <button
                            onClick={() => navigate(
                                channel.context_type === "production_order"
                                    ? `/production/orders/${channel.context_id}`
                                    : `/sales/orders/${channel.context_id}`
                            )}
                            title="Open order" aria-label="Open order"
                            className="p-2 rounded-lg text-surface-400 hover:bg-surface-100 hover:text-brand-600 transition-colors flex items-center"
                        >
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/>
                            </svg>
                        </button>
                    )}
                </div>

                {waitingHere && (
                    <div role="status" className={clsx(
                        "flex items-center gap-2 px-4 py-1.5 text-xs border-b",
                        waitingHere.level === "escalated" ? "bg-danger-50 border-danger-100 text-danger-800"
                            : waitingHere.level === "warn" ? "bg-amber-50 border-amber-100 text-amber-900"
                            : "bg-brand-50/60 border-brand-100 text-brand-800",
                    )}>
                        <span aria-hidden="true" className={clsx("w-1.5 h-1.5 rounded-full shrink-0",
                            waitingHere.level === "escalated" ? "bg-danger-500" : waitingHere.level === "warn" ? "bg-amber-500" : "bg-brand-500")} />
                        <span className="min-w-0 flex-1 truncate">
                            {waitingHere.pending_count === 1 ? "A message is" : `${waitingHere.pending_count} messages are`} waiting on your reply
                            {waitingHere.pending_since && <> · {waited(waitingHere.pending_since)}</>}
                        </span>
                        <button type="button" onClick={markHandled} disabled={handling}
                            className="shrink-0 rounded-md px-2 py-0.5 font-medium hover:bg-white/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 disabled:opacity-50"
                            title="No reply needed — clears it for you only">
                            {handling ? "Marking…" : "Mark handled"}
                        </button>
                    </div>
                )}

                {search !== null && (() => {
                    const needle = search.trim().toLowerCase();
                    const ids = needle ? messages.filter(m => m.type !== "system" && m.body.toLowerCase().includes(needle)).map(m => m.id) : [];
                    const cur = ids.length ? Math.min(matchIdx, ids.length - 1) : 0;
                    const jump = (i: number) => {
                        const el = scrollAreaRef.current; if (!el || !ids.length) return;
                        setMatchIdx(i);
                        const target = el.querySelector<HTMLElement>(`[data-mid="${ids[i]}"]`);
                        // Scroll the PANE, never scrollIntoView (see the ref's docblock).
                        if (target) el.scrollTop = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - el.clientHeight / 3;
                    };
                    return (
                        <div className="hidden sm:flex items-center gap-2 px-5 py-2 border-b border-surface-200 bg-white shrink-0 text-sm">
                            <input autoFocus value={search} onChange={e => { setSearch(e.target.value); setMatchIdx(0); }}
                                onKeyDown={e => { if (e.key === "Enter" && ids.length) jump(e.shiftKey ? (cur - 1 + ids.length) % ids.length : (cur + 1) % ids.length); }}
                                placeholder="Search in this conversation" aria-label="Search in this conversation"
                                className="flex-1 min-w-0 bg-surface-100 rounded-lg px-3 py-1.5 outline-none focus:bg-white focus:ring-1 focus:ring-brand-300" />
                            <span className="text-xs text-surface-500 tabular-nums whitespace-nowrap">{needle ? (ids.length ? `${cur + 1} of ${ids.length}` : "No matches") : "Type to search"}</span>
                            <button onClick={() => jump((cur - 1 + ids.length) % ids.length)} disabled={!ids.length} aria-label="Previous match" className="w-7 h-7 rounded-lg hover:bg-surface-100 disabled:opacity-30">↑</button>
                            <button onClick={() => jump((cur + 1) % ids.length)} disabled={!ids.length} aria-label="Next match" className="w-7 h-7 rounded-lg hover:bg-surface-100 disabled:opacity-30">↓</button>
                            <button onClick={() => setSearch(null)} aria-label="Close search" className="w-7 h-7 rounded-lg hover:bg-surface-100 text-surface-500">✕</button>
                        </div>
                    );
                })()}

                {/* Context pill — the order this thread is about, one tap from the
                    conversation. Was two dense rows inside the header; now a quiet
                    capsule beneath it so the header stays a header. */}
                {orderCtx && (
                    <button
                        onClick={() => navigate(
                            channel.context_type === "production_order"
                                ? `/production/orders/${channel.context_id}`
                                : `/sales/orders/${channel.context_id}`
                        )}
                        title="Open order"
                        className="hidden sm:flex mx-5 mt-2 shrink-0 items-center gap-1.5 rounded-full bg-surface-50 border border-surface-200 px-3 py-1.5 text-xs text-left min-w-0 hover:bg-surface-100 transition-colors"
                    >
                        <span className="font-mono font-bold text-surface-700 shrink-0">{orderCtx.orderNumber}</span>
                        {orderCtx.currentStage && <span className="text-surface-500 truncate">· {orderCtx.currentStage}</span>}
                        {orderCtx.dueDate && (() => {
                            const { label, cls } = fmtDueDate(orderCtx.dueDate);
                            return <span className={clsx("shrink-0", cls)}>· {label}</span>;
                        })()}
                        {orderCtx.completion != null && (
                            <span className={clsx("shrink-0", orderCtx.completion >= 100 ? "text-success-600 font-medium" : "text-surface-500")}>· {orderCtx.completion}%</span>
                        )}
                        {orderCtx.priority && orderCtx.priority !== "normal" && (
                            <span className={clsx("text-2xs font-bold uppercase shrink-0", PRIORITY_COLOURS[orderCtx.priority] ?? "text-surface-400")}>{orderCtx.priority}</span>
                        )}
                        {orderCtx.status && (() => {
                            const sc = PROD_STATUS_COLOURS[orderCtx.status] ?? { text: "text-surface-500", bg: "bg-surface-100" };
                            return (
                                <span className={clsx("ml-auto text-2xs font-semibold px-2 py-0.5 rounded-full shrink-0", sc.text, sc.bg)}>
                                    {orderCtx.status.replace(/_/g, " ")}
                                </span>
                            );
                        })()}
                    </button>
                )}

                {/* Messages */}
                {/* Tinted canvas, as Nuru does it (their --background #f6f4ee). White
                    bubbles were previously invisible against a white thread — this is
                    what made the page read flat. brand-50/60 turned out to still be
                    within a hair of white on real phone screens, so the tint is now
                    brand-100/50: a definite warm ground the white cards sit ON. */}
                {/* role="log": a screen reader announces new messages as they arrive
                    without stealing focus from the composer. */}
                <div ref={scrollAreaRef} onScroll={onThreadScroll} role="log" aria-live="polite" aria-relevant="additions" aria-label="Messages"
                    className="flex-1 overflow-y-auto py-2 scroll-touch overscroll-contain chat-paper">
                    {hasMore && (
                        <div className="flex justify-center pb-2">
                            <button onClick={async () => {
                                if (!messages.length) return;
                                const data = await channelApi.messages(channel.id, messages[0].id);
                                const el = scrollAreaRef.current;
                                if (el) restoreRef.current = { h: el.scrollHeight, t: el.scrollTop };
                                pinnedRef.current = false;   // reading history now
                                setMessages(prev => [...data.messages, ...prev]);
                                setHasMore(data.has_more);
                            }} className="text-xs text-brand-600 hover:underline px-4 py-1.5 rounded-full bg-brand-50 border border-brand-100">
                                Load earlier messages
                            </button>
                        </div>
                    )}
                    {isLoading ? (
                        <div className="flex items-center justify-center h-full text-sm text-surface-400">Loading…</div>
                    ) : grouped.length === 0 ? (
                        <div className="flex flex-col items-center justify-center h-full gap-3 px-6 text-center">
                            <div className="w-14 h-14 rounded-2xl bg-white border border-surface-200 flex items-center justify-center text-brand-500 shadow-sm">
                                <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>
                                </svg>
                            </div>
                            <div>
                                <p className="text-sm font-semibold text-surface-700">No messages yet</p>
                                <p className="text-xs text-surface-400 mt-0.5">
                                    Say hello — or type <span className="font-mono text-2xs bg-surface-100 text-surface-600 px-1 py-0.5 rounded">#</span> to link an order.
                                </p>
                            </div>
                        </div>
                    ) : (<div ref={contentRef}>{(() => {
                        // The first message that was unread when I opened this thread.
                        let left = unreadAtOpen.current;
                        let firstNewId: ChannelMessage["id"] | null = null;
                        if (left > 0) {
                            for (let k = messages.length - 1; k >= 0 && left > 0; k--) {
                                const m = messages[k];
                                if (m.type !== "system" && m.user?.id !== user?.id) { firstNewId = m.id; left--; }
                            }
                        }
                        return grouped.map(({ date, messages: msgs }) => (
                        <div key={date}>
                            {/* Sticky pill: scroll back through a long day and you never
                                lose track of which day you're reading. */}
                            <div className="sticky top-0 z-10 flex justify-center py-1.5 pointer-events-none">
                                <span className="text-2xs font-semibold text-surface-500 bg-white shadow-[0_1px_1px_rgba(0,0,0,0.08)] px-2.5 py-1 rounded-lg">
                                    {date}
                                </span>
                            </div>
                            {msgs.map((msg, i) => (
                                <div key={msg.id}>
                                {msg.id === firstNewId && (
                                    <div role="separator" aria-label="New messages" className="flex items-center gap-3 px-4 my-2">
                                        <span className="h-px flex-1 bg-brand-200" />
                                        <span className="text-2xs font-semibold uppercase tracking-wider text-brand-600">New messages</span>
                                        <span className="h-px flex-1 bg-brand-200" />
                                    </div>
                                )}
                                <MessageBubble message={msg} channelId={channel.id}
                                    continued={isContinuation(msg, msgs[i - 1])}
                                    currentUserId={user?.id} onReply={setReplyTo}
                                    onDeleted={id => setMessages(prev => prev.filter(m => m.id !== id))}
                                    onEdited={updated => setMessages(prev => prev.map(m => m.id === updated.id ? updated : m))}
                                    onReaction={(msgId, reactions) =>
                                        setMessages(prev => prev.map(m => m.id === msgId ? { ...m, reactions } : m))
                                    }
                                    ticks={ticksFor(msg)} showAvatar={channel.type !== "dm"}
                                    highlighted={search !== null && !!search.trim() && msg.type !== "system" && msg.body.toLowerCase().includes(search.trim().toLowerCase())}
                                    startEditing={editId === msg.id} onEditStarted={() => setEditId(null)} />
                                </div>
                            ))}
                        </div>
                    ));
                    })()}</div>)}
                    {typing.filter(n => n !== (user?.first_name ?? "")).length > 0 && (
                        <div className="flex items-center gap-2 px-4 py-2">
                            {/* Three breathing dots read as "someone is there" far faster
                                than the word "typing" ever does. */}
                            <span className="flex items-center gap-1 bg-white shadow-[0_1px_1px_rgba(0,0,0,0.09)] rounded-[10px] px-3 py-2.5">
                                {[0, 150, 300].map(delay => (
                                    <span key={delay} className="w-1.5 h-1.5 rounded-full bg-surface-400 animate-bounce motion-reduce:animate-none"
                                        style={{ animationDelay: `${delay}ms`, animationDuration: "1s" }} />
                                ))}
                            </span>
                            <span className="text-xs text-surface-400">
                                {typing.join(", ")} {typing.length === 1 ? "is" : "are"} typing…
                            </span>
                        </div>
                    )}
                </div>

                <Composer
                    channelId={channel.id}
                    channelName={channel.name}
                    channelType={channel.type}
                    channelContextType={channel.context_type ?? null}
                    channelMemberIds={channelMemberIds}
                    replyTo={replyTo}
                    onClearReply={() => setReplyTo(null)}
                    onSent={msg => { setMessages(prev => prev.some(m => String(m.id) === String(msg.id)) ? prev : [...prev, msg]); setTimeout(() => scrollToBottom(), 50); }}
                    onEditLast={() => { const last = [...messages].reverse().find(m => m.user?.id === user?.id && m.type !== "system"); if (last) setEditId(last.id); }}
                    incomingFiles={dropped} onIncomingHandled={() => setDropped(null)}
                    draftRef={draftRef} insertRef={insertRef}
                    fill={{ order: orderCtx?.orderNumber ?? "", customer: orderCtx?.customer ?? "", name: channel.type === "dm" ? channel.name.split(" ")[0] : channel.name }} />
                {dragging && (
                    <div className="absolute inset-0 z-20 bg-brand-50/80 border-4 border-dashed border-brand-300 flex items-center justify-center text-brand-700 font-bold text-lg pointer-events-none" aria-hidden="true">
                        Drop to attach
                    </div>
                )}
            </div>

            {/* The info panel (desk). Contact or space, the order, Assist, media,
                members — what WhatsApp Web shows on the right. */}
            {panel && (
                <InfoPanel channel={channelFull} orderCtx={orderCtx} onlineIds={onlineIds} messages={messages}
                    isSpace={isSpace} onClose={() => setPanel(false)} onSettings={() => setShowSettings(true)}
                    draftRef={draftRef} insertRef={insertRef} />
            )}

            {showSettings && isSpace && (
                <SpaceSettings channel={channelFull} currentUserId={user?.id} onClose={() => setShowSettings(false)} />
            )}
        </div>
    );
}

// ─── New Space modal ──────────────────────────────────────────────────────────

function NewSpaceModal({ onClose, onCreated, currentUserId }: {
    onClose: () => void; onCreated: (c: Channel) => void; currentUserId?: number;
}) {
    const [name, setName]         = useState("");
    const [desc, setDesc]         = useState("");
    const [isPrivate, setIsPrivate] = useState(false);
    const [members, setMembers]   = useState<MentionUser[]>([]);

    const mutation = useMutation({
        mutationFn: () => channelApi.create({ name, description: desc || undefined, is_private: isPrivate, member_ids: members.map(m => m.id) }),
        onSuccess: data => { onCreated(data.channel); onClose(); },
    });

    const toggleMember = (u: MentionUser) =>
        setMembers(prev => prev.some(p => p.id === u.id) ? prev.filter(p => p.id !== u.id) : [...prev, u]);

    return (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg p-6 max-h-[90vh] overflow-y-auto">
                <h2 className="text-base font-bold text-surface-900 mb-4">New Space</h2>
                <div className="space-y-4">
                    <div>
                        <label className="label text-xs">Name <span className="text-danger">*</span></label>
                        <input className="input" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. production-team" maxLength={80} />
                    </div>
                    <div>
                        <label className="label text-xs">Description</label>
                        <input className="input" value={desc} onChange={e => setDesc(e.target.value)} placeholder="What's this space for?" maxLength={500} />
                    </div>

                    {/* Privacy toggle */}
                    <div className={clsx("flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-colors",
                        isPrivate ? "border-amber-300 bg-amber-50" : "border-surface-200 bg-surface-50")}
                        onClick={() => setIsPrivate(v => !v)}>
                        <div className={clsx("w-8 h-8 rounded-lg flex items-center justify-center shrink-0",
                            isPrivate ? "bg-amber-100 text-amber-600" : "bg-white text-surface-400")}>
                            {isPrivate
                                ? <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>
                                : <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 010 20M12 2a15.3 15.3 0 000 20"/></svg>
                            }
                        </div>
                        <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-surface-800">{isPrivate ? "Private - marked with a lock" : "Standard - marked with #"}</p>
                            <p className="text-2xs text-surface-400 mt-0.5">
                                Only the people added to a space can see it, either way.
                            </p>
                        </div>
                        <div className={clsx("relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors mt-0.5",
                            isPrivate ? "bg-amber-400" : "bg-surface-200")}>
                            <span className={clsx("inline-block h-4 w-4 rounded-full bg-white shadow transition-transform", isPrivate ? "translate-x-4" : "translate-x-0")} />
                        </div>
                    </div>

                    <MemberPicker selected={members} onToggle={toggleMember}
                        excludeIds={currentUserId ? [currentUserId] : []} label="Add members (optional)" />
                </div>
                <div className="flex gap-3 mt-5">
                    <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
                    <button onClick={() => mutation.mutate()} disabled={!name.trim() || mutation.isPending} className="btn-primary flex-1">
                        {mutation.isPending ? "Creating…" : "Create Space"}
                    </button>
                </div>
            </div>
        </div>
    );
}

// ─── All spaces (admin and super admin) ───────────────────────────────────────
//
// Which spaces exist and who is in them. Staff see only the conversations they
// are in; the two overseeing roles can also see this list and put people in or
// take them out. It shows no message text: to read a space an admin joins it,
// and the space announces that to its members.

function AllSpacesModal({ onClose, onOpen, currentUserId }: {
    onClose: () => void; onOpen: (id: number) => void; currentUserId?: number;
}) {
    const qc = useQueryClient();
    const [openId, setOpenId] = useState<number | null>(null);
    const [adding, setAdding] = useState<MentionUser[]>([]);
    const [error, setError]   = useState<string | null>(null);

    const { data, isLoading, isError } = useQuery({
        queryKey: ["channels-all-spaces"],
        queryFn:  () => channelApi.allSpaces(),
    });
    const spaces = data?.spaces ?? [];

    const refresh = () => {
        qc.invalidateQueries({ queryKey: ["channels-all-spaces"] });
        qc.invalidateQueries({ queryKey: ["channels"] });
    };
    const fail = (e: unknown) =>
        setError((e as { response?: { data?: { message?: string } } })?.response?.data?.message ?? "That did not save. Try again.");

    const addMutation = useMutation({
        mutationFn: async ({ spaceId, ids }: { spaceId: number; ids: number[] }) => {
            for (const id of ids) await channelApi.addMember(spaceId, id);
        },
        onSuccess: () => { setAdding([]); setError(null); refresh(); },
        onError: fail,
    });
    const removeMutation = useMutation({
        mutationFn: ({ spaceId, userId }: { spaceId: number; userId: number }) => channelApi.removeMember(spaceId, userId),
        onSuccess: () => { setError(null); refresh(); },
        onError: fail,
    });
    const busy = addMutation.isPending || removeMutation.isPending;

    return (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="All spaces">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-xl p-6 max-h-[90vh] overflow-y-auto">
                <div className="flex items-start gap-3 mb-1">
                    <h2 className="text-base font-bold text-surface-900">All spaces</h2>
                    <button onClick={onClose} aria-label="Close" className="ml-auto w-7 h-7 rounded-full text-surface-400 hover:bg-surface-100">✕</button>
                </div>
                <p className="text-xs text-surface-500 mb-4">
                    Every space and who is in it. Direct messages are private and are not listed.
                    To read a space, join it; its members are told.
                </p>

                {error && <p className="mb-3 text-xs text-danger">{error}</p>}
                {isLoading && <p className="text-sm text-surface-400 text-center py-6">Loading…</p>}
                {isError && <p className="text-sm text-danger text-center py-6">Could not load the spaces.</p>}
                {!isLoading && !isError && spaces.length === 0 && (
                    <p className="text-sm text-surface-400 text-center py-6">No spaces yet.</p>
                )}

                <div className="space-y-2">
                    {spaces.map(space => {
                        const open = openId === space.id;
                        return (
                            <div key={space.id} className="border border-surface-200 rounded-xl">
                                <button onClick={() => { setOpenId(open ? null : space.id); setAdding([]); setError(null); }}
                                    aria-expanded={open}
                                    className="w-full flex items-center gap-3 px-3 py-2.5 text-left">
                                    <span className="w-8 h-8 rounded-lg bg-surface-100 text-surface-600 flex items-center justify-center font-bold shrink-0">#</span>
                                    <span className="flex-1 min-w-0">
                                        <span className="block text-sm font-semibold text-surface-900 truncate">{space.name}</span>
                                        <span className="block text-2xs text-surface-400 truncate">
                                            {space.members.length} {space.members.length === 1 ? "member" : "members"}
                                            {space.created_by ? ` · created by ${space.created_by}` : ""}
                                        </span>
                                    </span>
                                    <span className={clsx("px-2 py-0.5 rounded-full text-2xs font-semibold shrink-0",
                                        space.is_member ? "bg-success-light text-success-dark" : "bg-surface-100 text-surface-500")}>
                                        {space.is_member ? "You are in it" : "Not a member"}
                                    </span>
                                </button>

                                {open && (
                                    <div className="px-3 pb-3 space-y-3 border-t border-surface-100 pt-3">
                                        {space.description && <p className="text-xs text-surface-500">{space.description}</p>}
                                        <ul className="space-y-1">
                                            {space.members.map(m => (
                                                <li key={m.id} className="flex items-center gap-2.5 text-xs">
                                                    <Avatar initials={m.initials} name={m.name} />
                                                    <span className="flex-1 min-w-0 truncate font-semibold text-surface-800">
                                                        {m.name}{m.role === "admin" ? " · space admin" : ""}
                                                    </span>
                                                    <button disabled={busy}
                                                        onClick={() => removeMutation.mutate({ spaceId: space.id, userId: m.id })}
                                                        className="text-danger hover:underline disabled:opacity-50">
                                                        {m.id === currentUserId ? "Leave" : "Remove"}
                                                    </button>
                                                </li>
                                            ))}
                                            {space.members.length === 0 && <li className="text-xs text-surface-400">Nobody is in this space.</li>}
                                        </ul>

                                        <MemberPicker selected={adding}
                                            onToggle={u => setAdding(prev => prev.some(p => p.id === u.id) ? prev.filter(p => p.id !== u.id) : [...prev, u])}
                                            excludeIds={space.members.map(m => m.id)} label="Add people" />

                                        <div className="flex flex-wrap gap-2">
                                            <button disabled={!adding.length || busy}
                                                onClick={() => addMutation.mutate({ spaceId: space.id, ids: adding.map(a => a.id) })}
                                                className="btn-primary text-xs">
                                                {addMutation.isPending ? "Adding…" : `Add ${adding.length || ""}`.trim()}
                                            </button>
                                            {space.is_member ? (
                                                <button onClick={() => { onOpen(space.id); onClose(); }} className="btn-secondary text-xs">Open space</button>
                                            ) : currentUserId ? (
                                                <button disabled={busy}
                                                    onClick={() => addMutation.mutate({ spaceId: space.id, ids: [currentUserId] })}
                                                    className="btn-secondary text-xs">
                                                    Join to read (members are told)
                                                </button>
                                            ) : null}
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

// ─── User directory ───────────────────────────────────────────────────────────

function UserDirectory({ onOpenDm, onClose }: { onOpenDm: (id: number) => void; onClose: () => void }) {
    const [q, setQ]        = useState("");
    const searchHint       = useStaffSearchHint();
    const { user }         = useAuthStore();
    const qc               = useQueryClient();
    const { data: all = [], isLoading } = useAllStaff();
    const { data: searched = [] } = useStaffSearch(q);
    const list = q.trim() ? searched : all;

    const dmMutation = useMutation({
        mutationFn: (userId: number) => channelApi.openDm(userId),
        onSuccess: data => { qc.invalidateQueries({ queryKey: ["channels"] }); onOpenDm(data.channel.id); onClose(); },
    });
    // Message by work status (People C2): everyone clocked in now / on today's roster → a space with those people.
    const { can } = usePermissions();
    const audiences = useQuery({ queryKey: ["message-audiences"], queryFn: () => audiencesApi.list(), enabled: can("attendance.view_team"), staleTime: 30_000 });
    const spaceMutation = useMutation({
        mutationFn: (a: Audience) => channelApi.create({
            name: (a.key === "clocked_in" ? "On shift · " : "Today's roster · ") + new Date().toLocaleDateString("en-KE", { day: "numeric", month: "short" }),
            description: a.key === "clocked_in" ? "Everyone clocked in when this was opened." : "Everyone on today's published roster.",
            is_private: true, member_ids: a.people.map(p => p.id),
        }),
        onSuccess: data => { qc.invalidateQueries({ queryKey: ["channels"] }); onOpenDm(data.channel.id); onClose(); },
    });

    return (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm max-h-[70vh] flex flex-col">
                <div className="flex items-center justify-between px-4 py-3.5 border-b border-line shrink-0">
                    <h3 className="text-sm font-bold text-surface-900">New Message</h3>
                    <button onClick={onClose} className="text-surface-400 hover:text-surface-700 p-1 rounded"
aria-label="Close">
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12"/>
                        </svg>
                    </button>
                </div>
                <div className="px-4 py-2 border-b border-line shrink-0">
                    <input className="input" value={q} onChange={e => setQ(e.target.value)} placeholder={searchHint} autoFocus />
                </div>
                <div className="flex-1 overflow-y-auto py-2">
                    {!q.trim() && (audiences.data?.audiences ?? []).map(a => (
                        <button key={a.key} onClick={() => a.people.length && spaceMutation.mutate(a)} disabled={spaceMutation.isPending || a.people.length === 0}
                            className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-surface-50 transition-colors text-left disabled:opacity-50">
                            <div className="w-9 h-9 rounded-full bg-emerald-500/15 flex items-center justify-center shrink-0 text-emerald-700">{a.key === "clocked_in" ? "🟢" : "📅"}</div>
                            <div className="flex-1 min-w-0">
                                <p className="text-sm font-semibold text-surface-800 truncate">{a.label}</p>
                                <p className="text-xs text-surface-400 truncate">{a.people.length === 0 ? "Nobody right now" : a.people.length === 1 ? a.people[0].name : `${a.people.length} people · opens a space`}</p>
                            </div>
                        </button>
                    ))}
                    {isLoading ? (
                        <div className="flex items-center justify-center py-8 text-sm text-surface-400">Loading…</div>
                    ) : list.filter(u => u.id !== user?.id).length === 0 ? (
                        <div className="flex items-center justify-center py-8 text-sm text-surface-400">No users found</div>
                    ) : list.filter(u => u.id !== user?.id).map(u => (
                        <button key={u.id} onClick={() => dmMutation.mutate(u.id)} disabled={dmMutation.isPending}
                            className="w-full flex items-center gap-3 px-4 py-2.5 hover:bg-surface-50 transition-colors text-left">
                            <div className="w-9 h-9 rounded-full bg-brand-500/15 flex items-center justify-center shrink-0">
                                <span className="text-brand-600 text-sm font-bold">{u.initials}</span>
                            </div>
                            <div className="flex-1 min-w-0">
                                <p className="text-sm font-semibold text-surface-800 truncate">{u.name}</p>
                                {u.email && <p className="text-xs text-surface-400 truncate">{u.email}</p>}
                            </div>
                            <svg className="w-4 h-4 text-surface-500 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"/>
                            </svg>
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}

// ─── Channel list item ────────────────────────────────────────────────────────
// A conversation row reads like a messenger, not a menu: identity avatar in a
// stable per-person colour, name + relative time on one line, preview + unread
// badge on the next. Unread rows carry visual weight; read rows recede.

/** WhatsApp-style relative time: now · 12m · 14:05 · Yest · Mon · 12 Jul */
function fmtWhen(iso?: string | null): string | null {
    if (!iso) return null;
    const d = new Date(iso);
    const now = new Date();
    const diff = now.getTime() - d.getTime();
    if (diff < 60_000) return "now";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
    if (d.toDateString() === now.toDateString())
        return d.toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === new Date(now.getTime() - 86_400_000).toDateString()) return "Yest";
    if (diff < 6 * 86_400_000) return d.toLocaleDateString("en-KE", { weekday: "short" });
    return d.toLocaleDateString("en-KE", { day: "2-digit", month: "short" });
}


// ─── Chat list (WhatsApp Business direction, owner 23 Oct 2026) ───────────────
//
// One list in recency order, whatever kind of conversation it is, with filter
// chips where the three sidebar sections used to be. On a phone it is a screen
// of its own (the thread takes over when one is open); on a desk it is the
// left pane. Order and production threads carry a label, as WhatsApp Business
// labels do, from data the hub already has.

type ChatFilter = "all" | "unread" | "reply" | "orders" | "spaces" | "people";

function ChatRow({ channel, active, onClick, currentUserName, snippet, onDismiss, waiting }: {
    channel: Channel; active: boolean; onClick: () => void; currentUserName?: string | null;
    /** Waiting on MY reply here (GET /channels/attention): its level colours the marker. */
    waiting?: AttentionChannel | null;
    /** A search hit: the matching message replaces the last-message preview. */
    snippet?: { text: string; count: number } | null;
    /** Order and production threads can be dismissed until their next message. */
    onDismiss?: () => void;
}) {
    const unread  = channel.unread_count ?? 0;
    const isDm    = channel.type === "dm";
    const ctx     = channel.context_type ?? null;
    const when    = fmtWhen(channel.last_message?.created_at ?? channel.last_activity_at);
    const mine    = !!currentUserName && channel.last_message?.user_name === currentUserName;
    // Swipe LEFT on a phone dismisses an order thread (touch pointer only).
    const swipe = useRef<{ x: number; y: number } | null>(null);
    const onPointerDown = (e: React.PointerEvent) => { if (e.pointerType === "touch" && onDismiss) swipe.current = { x: e.clientX, y: e.clientY }; };
    const onPointerUp   = (e: React.PointerEvent) => {
        const p = swipe.current; swipe.current = null; if (!p || !onDismiss) return;
        if (e.clientX - p.x < -64 && Math.abs(e.clientY - p.y) < 28) onDismiss();
    };
    return (
        <div className="relative group">
            <button onClick={onClick} onPointerDown={onPointerDown} onPointerUp={onPointerUp} onPointerCancel={() => { swipe.current = null; }}
                className={clsx(
                    "w-full flex items-center gap-3 px-4 py-2.5 sm:px-3 sm:py-2 text-left transition-colors",
                    "border-b border-surface-100 sm:border-0 sm:rounded-xl sm:mb-0.5",
                    active ? "sm:bg-brand-50" : "hover:bg-surface-50 active:bg-surface-100",
                )}>
                {isDm ? (
                    <div className={clsx("w-12 h-12 sm:w-10 sm:h-10 rounded-full bg-gradient-to-br flex items-center justify-center shrink-0 text-sm sm:text-xs font-bold text-white", avatarGradient(channel.name))}>
                        {initialsOf(channel.name)}
                    </div>
                ) : ctx ? (
                    <div className="w-12 h-12 sm:w-10 sm:h-10 rounded-2xl sm:rounded-xl bg-brand-50 text-brand-600 flex items-center justify-center shrink-0 text-xl sm:text-base" aria-hidden="true">
                        {ctx === "production_order" ? "⚙" : "🧵"}
                    </div>
                ) : (
                    <div className="w-12 h-12 sm:w-10 sm:h-10 rounded-2xl sm:rounded-xl bg-surface-800 flex items-center justify-center shrink-0 text-white">
                        {channel.is_private ? <LockIcon /> : <span className="text-base sm:text-sm font-bold">#</span>}
                    </div>
                )}
                <div className="flex-1 min-w-0">
                    <div className="flex items-baseline justify-between gap-2">
                        <p className={clsx("text-[15px] sm:text-[13.5px] truncate leading-tight flex items-center gap-1.5 min-w-0",
                            unread > 0 || active ? "font-bold text-surface-900" : "font-semibold text-surface-800")}>
                            {ctx && (
                                <span className={clsx("shrink-0 text-[9px] font-extrabold tracking-wider px-1.5 py-px rounded",
                                    ctx === "production_order" ? "bg-success-light text-success-dark" : "bg-brand-50 text-brand-700")}>
                                    {ctx === "production_order" ? "PRODUCTION" : "ORDER"}
                                </span>
                            )}
                            <span className="truncate">{channel.name}</span>
                        </p>
                        {when && (
                            <span className={clsx("text-[11px] shrink-0 tabular-nums", unread > 0 ? "text-brand-600 font-bold" : "text-surface-500")}>{when}</span>
                        )}
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                        {snippet ? (
                            <p className="text-[13px] sm:text-xs truncate text-surface-600">
                                <span className="text-brand-600 font-semibold">{snippet.count > 1 ? `${snippet.count} matches · ` : ""}</span>{snippet.text}
                            </p>
                        ) : channel.last_message ? (
                            <p className={clsx("text-[13px] sm:text-xs truncate", unread > 0 ? "text-surface-700" : "text-surface-500")}>
                                {mine ? <span className="text-surface-400">You: </span>
                                    : (!isDm && channel.last_message.user_name) ? `${channel.last_message.user_name.split(" ")[0]}: ` : null}
                                {stripMarkdown(channel.last_message.body)}
                            </p>
                        ) : (
                            <p className="text-[13px] sm:text-xs text-surface-400 italic truncate">No messages yet</p>
                        )}
                        <span className="shrink-0 flex items-center gap-1">
                            {waiting && (
                                <span title={`Waiting on your reply${waiting.pending_since ? ` · ${waited(waiting.pending_since)}` : ""}`}
                                    className={clsx("h-5 px-1.5 rounded-full text-[10px] font-bold uppercase tracking-wide flex items-center",
                                        waiting.level === "escalated" ? "bg-danger-500 text-white"
                                            : waiting.level === "warn" ? "bg-amber-400 text-amber-950"
                                            : "bg-brand-50 text-brand-700 ring-1 ring-brand-200")}>
                                    Reply
                                </span>
                            )}
                            {unread > 0 && (
                                <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-brand-500 text-white text-[11px] font-bold flex items-center justify-center tabular-nums">
                                    {unread > 99 ? "99+" : unread}
                                </span>
                            )}
                        </span>
                    </div>
                </div>
            </button>
            {onDismiss && (
                <button onClick={e => { e.stopPropagation(); onDismiss(); }} title="Dismiss until its next message" aria-label={`Dismiss ${channel.name}`}
                    className="hidden sm:flex absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full items-center justify-center text-surface-400 hover:text-danger hover:bg-white opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity">
                    ✕
                </button>
            )}
        </div>
    );
}

function ChatList({ channels, activeId, onSelect, currentUserName, onNewMessage, onNewSpace, onQuickReplies, onAllSpaces, onDismiss, recentlyDismissed, onUndismiss }: {
    channels: Channel[]; activeId: number | null; onSelect: (id: number) => void; currentUserName?: string | null;
    onNewMessage: () => void; onNewSpace: () => void; onQuickReplies: () => void;
    /** Present only for admin and super admin: the list of every space. */
    onAllSpaces?: () => void;
    onDismiss: (c: Channel) => void; recentlyDismissed: Channel[]; onUndismiss: (id: number) => void;
}) {
    const [q, setQ]           = useState("");
    const [filter, setFilter] = useState<ChatFilter>("all");
    const [fab, setFab]       = useState(false);
    const [debounced, setDebounced] = useState("");
    useEffect(() => { const t = setTimeout(() => setDebounced(q.trim()), 300); return () => clearTimeout(t); }, [q]);

    // Message text is the server's to search; names and previews are matched here.
    const { data: hits, isFetching: searching } = useQuery({
        queryKey: ["channel-search", debounced],
        queryFn: () => channelApi.search(debounced),
        enabled: debounced.length >= 2,
        staleTime: 30_000,
    });
    const hitFor = new Map<number, { text: string; count: number }>();
    (hits?.hits ?? []).forEach(h => hitFor.set(h.channel_id, { text: h.snippet, count: h.count }));

    const needle = q.trim().toLowerCase();
    const byActivity = (a: Channel, b: Channel) =>
        (b.last_activity_at ? new Date(b.last_activity_at).getTime() : 0) -
        (a.last_activity_at ? new Date(a.last_activity_at).getTime() : 0);
    // Waiting on my reply, per conversation (the same answer as the floating notices).
    const { data: attention } = useAttention();
    const waitingFor = new Map((attention?.channels ?? []).filter(a => a.pending_count > 0).map(a => [a.channel_id, a]));
    const rows = channels
        .filter(c => {
            if (filter === "unread"  && !(c.unread_count ?? 0)) return false;
            if (filter === "reply"   && !waitingFor.has(c.id)) return false;
            if (filter === "orders"  && !c.context_type) return false;
            if (filter === "spaces"  && (c.type === "dm" || c.context_type)) return false;
            if (filter === "people"  && c.type !== "dm") return false;
            if (!needle) return true;
            return c.name.toLowerCase().includes(needle)
                || (c.description ?? "").toLowerCase().includes(needle)
                || (c.last_message?.body ?? "").toLowerCase().includes(needle)
                || hitFor.has(c.id);
        })
        .sort(byActivity);
    const unreadCount = channels.filter(c => (c.unread_count ?? 0) > 0).length;

    const chip = (key: ChatFilter, label: string, count?: number) => (
        <button key={key} type="button" onClick={() => setFilter(key)} aria-pressed={filter === key}
            className={clsx("shrink-0 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-full text-[13px] sm:text-xs font-semibold whitespace-nowrap transition-colors",
                filter === key ? "bg-brand-50 text-brand-700" : "bg-surface-100 text-surface-600 hover:bg-surface-200")}>
            {label}{count ? <span className="ml-1 tabular-nums">{count}</span> : null}
        </button>
    );

    return (
        <div className="flex flex-col h-full min-h-0 bg-white">
            <div className="px-4 pt-3 pb-2 sm:px-3 sm:pt-3 shrink-0">
                <div className="flex items-center justify-between">
                    <h2 className="text-[26px] sm:text-lg font-bold text-surface-900 tracking-tight">Messages</h2>
                    <div className="hidden sm:flex items-center gap-1">
                        <MessageAlertButtons />
                        <button onClick={onNewMessage} title="New message" aria-label="New message"
                            className="w-8 h-8 rounded-full flex items-center justify-center text-surface-500 hover:text-brand-600 hover:bg-brand-50 transition-colors">
                            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
                            </svg>
                        </button>
                        <button onClick={onNewSpace} title="New space" aria-label="New space"
                            className="w-8 h-8 rounded-full flex items-center justify-center text-surface-500 hover:text-brand-600 hover:bg-brand-50 transition-colors text-base font-bold">#</button>
                        <button onClick={onQuickReplies} title="Quick replies" aria-label="Quick replies"
                            className="w-8 h-8 rounded-full flex items-center justify-center text-surface-500 hover:text-brand-600 hover:bg-brand-50 transition-colors text-base font-bold">/</button>
                        {onAllSpaces && (
                            <button onClick={onAllSpaces} title="All spaces" aria-label="All spaces"
                                className="w-8 h-8 rounded-full flex items-center justify-center text-surface-500 hover:text-brand-600 hover:bg-brand-50 transition-colors">
                                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16"/>
                                </svg>
                            </button>
                        )}
                    </div>
                </div>
                <BannersPrompt />
                <label className="mt-2.5 flex items-center gap-2 rounded-xl bg-surface-100 px-3 py-2 sm:py-1.5 text-[14px] sm:text-xs text-surface-500 focus-within:bg-white focus-within:ring-1 focus-within:ring-brand-300">
                    <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="11" cy="11" r="7"/><path strokeLinecap="round" d="M20 20l-3.5-3.5"/></svg>
                    <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search people, spaces, orders, messages"
                        aria-label="Search conversations and messages"
                        className="flex-1 min-w-0 bg-transparent outline-none text-surface-900 placeholder:text-surface-400" />
                    {searching ? <span className="text-2xs text-surface-400">…</span>
                        : q && <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="text-surface-400 hover:text-surface-700">✕</button>}
                </label>
                <div className="mt-2.5 flex gap-1.5 overflow-x-auto no-scrollbar -mx-1 px-1" role="tablist" aria-label="Filter conversations">
                    {chip("all", "All")}
                    {chip("unread", "Unread", unreadCount)}
                    {chip("reply", "Needs reply", waitingFor.size)}
                    {chip("orders", "Orders")}
                    {chip("spaces", "Spaces")}
                    {chip("people", "People")}
                </div>
                {recentlyDismissed.length > 0 && (
                    <div className="mt-2 flex items-center gap-2 text-xs text-surface-500 px-1">
                        <span className="truncate">Dismissed “{recentlyDismissed[0].name}”</span>
                        <button type="button" onClick={() => onUndismiss(recentlyDismissed[0].id)} className="ml-auto font-bold text-brand-600 shrink-0">Undo</button>
                    </div>
                )}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto sm:px-2 pb-24 sm:pb-2">
                {rows.length === 0 ? (
                    <p className="text-sm text-surface-400 text-center px-6 py-10">
                        {needle ? "Nothing matches that." : filter === "unread" ? "Nothing unread." : "No conversations yet."}
                    </p>
                ) : rows.map(c => (
                    <ChatRow key={c.id} channel={c} active={c.id === activeId} onClick={() => onSelect(c.id)}
                        currentUserName={currentUserName}
                        snippet={needle && hitFor.has(c.id) && !c.name.toLowerCase().includes(needle) ? hitFor.get(c.id) : null}
                        onDismiss={c.context_type ? () => onDismiss(c) : undefined}
                        waiting={waitingFor.get(c.id) ?? null} />
                ))}
            </div>

            {/* Phone: the brand FAB, as WhatsApp's pencil. */}
            <button onClick={() => setFab(v => !v)} aria-label="New conversation" aria-expanded={fab}
                className="sm:hidden fixed right-4 z-30 w-14 h-14 rounded-2xl bg-brand-500 text-white shadow-[0_6px_16px_rgba(0,0,0,0.25)] flex items-center justify-center active:bg-brand-600"
                style={{ bottom: "calc(4.5rem + env(safe-area-inset-bottom, 0px))" }}>
                <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
                </svg>
            </button>
            {fab && (
                <div className="sm:hidden fixed inset-0 z-40 bg-black/30 flex items-end" onClick={() => setFab(false)} role="dialog" aria-modal="true" aria-label="New conversation">
                    <div className="w-full bg-white rounded-t-[20px] px-3 pt-2 shadow-[0_-8px_30px_rgba(0,0,0,0.2)]" style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom, 0px))" }} onClick={e => e.stopPropagation()}>
                        <div className="mx-auto w-9 h-1 rounded-full bg-surface-200 mb-2" aria-hidden="true" />
                        <button onClick={() => { setFab(false); onNewMessage(); }} className="w-full flex items-center gap-3 px-2 py-3 rounded-xl text-[15px] text-surface-800 active:bg-surface-50">
                            <span className="w-9 h-9 rounded-full bg-brand-50 text-brand-600 flex items-center justify-center">💬</span>New message
                        </button>
                        <button onClick={() => { setFab(false); onNewSpace(); }} className="w-full flex items-center gap-3 px-2 py-3 rounded-xl text-[15px] text-surface-800 active:bg-surface-50">
                            <span className="w-9 h-9 rounded-full bg-surface-100 text-surface-700 flex items-center justify-center font-bold">#</span>New space
                        </button>
                        <button onClick={() => { setFab(false); onQuickReplies(); }} className="w-full flex items-center gap-3 px-2 py-3 rounded-xl text-[15px] text-surface-800 active:bg-surface-50">
                            <span className="w-9 h-9 rounded-full bg-surface-100 text-surface-700 flex items-center justify-center font-bold">/</span>Quick replies
                        </button>
                        {onAllSpaces && (
                            <button onClick={() => { setFab(false); onAllSpaces(); }} className="w-full flex items-center gap-3 px-2 py-3 rounded-xl text-[15px] text-surface-800 active:bg-surface-50">
                                <span className="w-9 h-9 rounded-full bg-surface-100 text-surface-700 flex items-center justify-center font-bold">≡</span>All spaces
                            </button>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

// ─── CommsHub main ────────────────────────────────────────────────────────────

export default function CommsHub() {
    const { channelId } = useParams<{ channelId?: string }>();
    const navigate      = useNavigate();
    const { user }      = useAuthStore();

    // Phase 5: Sets --visual-viewport-height and --keyboard-height CSS vars
    // so the composer and mention popup can position above the software keyboard.
    useVisualViewport();
    const [showNewSpace, setShowNewSpace]   = useState(false);
    const [showDirectory, setShowDirectory] = useState(false);
    const [showQuick, setShowQuick]         = useState(false);
    const [showAllSpaces, setShowAllSpaces] = useState(false);
    const { isAdmin } = usePermissions();
    const [activeId, setActiveId]           = useState<number | null>(channelId ? parseInt(channelId) : null);
    // The URL is the truth: /comms is the list, /comms/:id the thread. On a
    // phone that is two screens (WhatsApp); on a desk, two panes.
    useEffect(() => { setActiveId(channelId ? parseInt(channelId) : null); }, [channelId]);

    const { data, isLoading, refetch } = useQuery({
        queryKey: ["channels"],
        queryFn: () => channelApi.list(),
        staleTime: 30_000,
        refetchInterval: 30_000,
    });

    const qc    = useQueryClient();
    const toast = useToastStore();

    // Channels the user has dismissed THIS session, kept client-side purely
    // for the "Recently dismissed" undo affordance below. index() excludes
    // dismissed channels entirely (the server has no reason to ever return
    // them to a normal channel-list call), so this is the only place that
    // knowledge exists on the frontend — it intentionally does NOT persist
    // across a page reload; a refreshed page just shows the clean list,
    // which is fine since the dismissal itself is still in effect server-side.
    const [recentlyDismissed, setRecentlyDismissed] = useState<Channel[]>([]);

    const dismissMutation = useMutation({
        mutationFn: (id: number) => channelApi.dismiss(id),
        // Optimistic: remove the channel from the cached list immediately so
        // the sidebar updates without waiting on the round-trip. Reconciles
        // with the server on the next 30s refetch (or sooner, on any
        // invalidation elsewhere) — if a message somehow lands in the same
        // instant the dismiss is sent, the channel simply reappears then.
        onMutate: async (id) => {
            const prev = qc.getQueryData<{ channels: Channel[] }>(["channels"]);
            qc.setQueryData<{ channels: Channel[] } | undefined>(["channels"], (old) =>
                old ? { channels: old.channels.filter(c => c.id !== id) } : old
            );
            return { prev };
        },
        onError: (_err, _id, ctx) => {
            if (ctx?.prev) qc.setQueryData(["channels"], ctx.prev);
            toast.error("Couldn't dismiss thread — please try again.");
        },
    });

    const undismissMutation = useMutation({
        mutationFn: (id: number) => channelApi.undismiss(id),
        onSuccess: (_data, id) => {
            setRecentlyDismissed(prev => prev.filter(c => c.id !== id));
            qc.invalidateQueries({ queryKey: ["channels"] });
        },
        onError: () => toast.error("Couldn't restore thread — please try again."),
    });

    const handleDismissThread = (channel: Channel) => {
        // If the dismissed thread happens to be the one currently open,
        // back out to the empty state rather than leaving a phantom active
        // channel that no longer appears in the sidebar.
        if (channel.id === activeId) {
            setActiveId(null);
            navigate("/comms", { replace: true });
        }
        dismissMutation.mutate(channel.id);
        setRecentlyDismissed(prev => [channel, ...prev.filter(c => c.id !== channel.id)]);
        toast.info(`Dismissed "${channel.name}" — it'll reappear if there's a new message, or restore it below.`);
    };

    const handleUndismissThread = (id: number) => {
        undismissMutation.mutate(id);
    };

    const channels      = data?.channels ?? [];
    const currentUserName = user ? `${user.first_name} ${user.last_name}` : null;
    const activeChannel = channels.find(c => c.id === activeId) ?? null;

    const selectChannel = (id: number) => {
        setActiveId(id);
        navigate(`/comms/${id}`, { replace: true });
    };

    return (
        <div className="flex h-full overflow-hidden sm:rounded-xl sm:border border-surface-200 bg-white sm:shadow-sm relative">

            {/* The chat list: a screen on a phone (hidden while a thread is open),
                the left pane on a desk. */}
            <div className={clsx("flex flex-col min-h-0 shrink-0 sm:w-80 sm:border-r border-surface-200",
                activeId ? "max-sm:hidden" : "max-sm:flex-1 max-sm:w-full")}>
                <ChatList
                    channels={channels}
                    activeId={activeId}
                    onSelect={selectChannel}
                    currentUserName={currentUserName}
                    onNewMessage={() => setShowDirectory(true)}
                    onNewSpace={() => setShowNewSpace(true)}
                    onQuickReplies={() => setShowQuick(true)}
                    onAllSpaces={isAdmin ? () => setShowAllSpaces(true) : undefined}
                    onDismiss={handleDismissThread}
                    recentlyDismissed={recentlyDismissed}
                    onUndismiss={handleUndismissThread}
                />
            </div>

            {/* Main */}
            <div className={clsx("flex-1 min-w-0 flex flex-col", !activeId && "max-sm:hidden")}>
                {activeChannel ? (
                    // Keyed: one conversation's messages, scroll position and refs
                    // must never carry over into the next person's thread.
                    <ChannelView key={activeChannel.id} channel={activeChannel} onOpenSidebar={() => { setActiveId(null); navigate("/comms"); }} />
                ) : (
                    <div className="flex flex-col items-center justify-center h-full gap-5 p-8 bg-gradient-to-b from-surface-50/60 to-white">
                        {/* A conversation, not an icon: the empty state speaks the same
                            bubble language as the chat it's inviting you into. */}
                        <div className="w-full max-w-[260px] space-y-2 select-none" aria-hidden="true">
                            <div className="flex items-end gap-1.5">
                                <div className="w-6 h-6 rounded-full bg-gradient-to-br from-success-500 to-info-600 flex items-center justify-center text-[9px] font-bold text-white shrink-0">PN</div>
                                <div className="rounded-2xl rounded-bl-md bg-white border border-surface-200 px-3.5 py-2 text-2xs text-surface-600 shadow-sm">
                                    The cassock batch is through QC 🎉
                                </div>
                            </div>
                            <div className="flex justify-end">
                                <div className="rounded-2xl rounded-br-md bg-surface-800 px-3.5 py-2 text-2xs text-white shadow-sm">
                                    Well done team — dispatch at 2pm.
                                </div>
                            </div>
                        </div>
                        <div className="text-center">
                            <h3 className="text-base font-bold text-surface-900">Your team, in one place</h3>
                            <p className="text-xs text-surface-400 mt-1 max-w-[260px]">
                                Direct messages, order threads and spaces — pick a conversation, or start one.
                            </p>
                        </div>
                        <div className="flex gap-2">
                            <button onClick={() => setShowDirectory(true)} className="btn-secondary text-xs">💬 New Message</button>
                            <button onClick={() => setShowNewSpace(true)} className="btn-primary text-xs"># New Space</button>
                        </div>
                    </div>
                )}
            </div>

            {showNewSpace && <NewSpaceModal currentUserId={user?.id} onClose={() => setShowNewSpace(false)} onCreated={c => { refetch(); selectChannel(c.id); }} />}
            {showDirectory && <UserDirectory onClose={() => setShowDirectory(false)} onOpenDm={id => { refetch(); selectChannel(id); }} />}
            {showQuick && <QuickRepliesModal onClose={() => setShowQuick(false)} />}
            {showAllSpaces && <AllSpacesModal currentUserId={user?.id} onClose={() => setShowAllSpaces(false)} onOpen={id => { refetch(); selectChannel(id); }} />}
        </div>
    );
}
