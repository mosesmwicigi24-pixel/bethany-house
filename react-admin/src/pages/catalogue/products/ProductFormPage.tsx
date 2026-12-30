import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm, useFieldArray, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { discountCapHint, usePromotionCap, withSalePriceCap } from "@/lib/discountCap";
import { z } from "zod";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import {
    DndContext,
    closestCenter,
    PointerSensor,
    useSensor,
    useSensors,
    type DragEndEvent,
} from "@dnd-kit/core";
import {
    SortableContext,
    horizontalListSortingStrategy,
    useSortable,
    arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { productsApi } from "@/api/products";
import { get } from "@/api/client";
import type { ProductImage, ProductVariant } from "@/api/products";
import { categoriesApi } from "@/api/categories";
import { useToastStore } from "@/store/toast.store";
import { usePermissions } from "@/hooks/usePermissions";
import {
    Field, useFieldAriaProps,
    Toggle,
    ConfirmDialog,
    FieldInput, FieldSelect, FieldTextarea
} from "@/components/setup/FormComponents";
import { Spinner } from "@/components/ui/Spinner";
import { Modal } from "@/components/ui/Modal";
import BomTab from "./components/BomTab";
import MeasurementProfilesTab, { type MeasurementField as ProfileMeasurementField, type ProfileName } from "./components/MeasurementProfilesTab";
import TaxRateSelector from "@/components/products/TaxRateSelector";
import { settingsApi } from "@/api/setup";
import type { ApiError } from "@/types";
import type { Currency } from "@/types/setup";
import { clsx } from "clsx";
import { RecordHistory } from "@/components/audit/AuditParts";
import { PendingChanges, PROPOSALS_QUERY_KEY } from "@/components/approvals/PendingChanges";
import { proposeChange, waitsForApproval } from "@/api/proposals";
import { autoPrice, followers, convertPrice, rateOf, baseOf } from "@/lib/autoPrice";
import { price } from "@/lib/customerMoney";
import { hasProductPrice, hasVariantPriceSale, usesLegacyVariantPrices, variantPriceDecision, type VariantPriceDecision, type VariantPriceMode } from "@/lib/variantPriceOverride";

// ── Schema ────────────────────────────────────────────────────────────────────

const catalogMetadataSchema = z.object({
    family_key: z.string().max(100).nullish(),
    family_name: z.string().max(150).nullish(),
    family_aliases: z.array(z.string().max(150)).max(30).nullish(),
    selling_unit: z.string().max(50).nullish(),
    units_per_sale: z.number().int().min(1).max(1000000).nullish(),
    included_items: z.array(z.object({
        product_id: z.number().int().positive(),
        quantity: z.number().int().min(1).max(1000000),
    })).max(30).nullish(),
    related_products: z.array(z.object({
        product_id: z.number().int().positive(),
        relationship: z.enum(["companion", "alternative", "upgrade"]),
    })).max(30).nullish(),
});

type CatalogMetadata = z.infer<typeof catalogMetadataSchema>;

const schema = z.object({
    sku: z.string().min(1, "SKU required"),
    slug: z.string().optional(),
    category_id: z.number().nullable(),
    product_type: z.enum(["simple", "variable", "made_to_order"]),
    status: z.enum(["draft", "active", "inactive", "archived"]),
    is_featured: z.boolean(),
    is_producible: z.boolean(),
    brand: z.string().optional(),
    tax_class: z.string().default("standard"),
    low_stock_threshold: z.coerce.number().int().min(0),
    weight: z.coerce.number().min(0).nullable().optional(),
    length: z.coerce.number().min(0).nullable().optional(),
    width: z.coerce.number().min(0).nullable().optional(),
    height: z.coerce.number().min(0).nullable().optional(),
    translations: z
        .array(
            z.object({
                language_code: z.string(),
                name: z.string().min(1, "Name required"),
                description: z
                    .string()
                    .refine(
                        (val) => {
                            // Strip HTML tags and trim whitespace — an empty editor emits "<p></p>"
                            const text = val.replace(/<[^>]*>/g, "").trim();
                            return text.length > 0;
                        },
                        { message: "Description required" },
                    ),
                short_description: z.string().optional(),
            }),
        )
        .min(1),
    prices: z
        .array(
            z.object({
                currency_code: z.string(),
                regular_price: z.coerce.number().min(0),
                sale_price: z.coerce.number().min(0).nullable().optional(),
                cost_price: z.coerce.number().min(0).nullable().optional(),
                sale_start_date: z.string().nullable().optional(),
                sale_end_date: z.string().nullable().optional(),
            }),
        )
        .min(1),
    seo: z
        .array(
            z.object({
                language_code: z.string(),
                meta_title: z.string().max(60).optional(),
                meta_description: z.string().max(160).optional(),
                meta_keywords: z.string().optional(),
                canonical_url: z.string().optional(),
                og_title: z.string().optional(),
                og_description: z.string().optional(),
            }),
        )
        .optional(),
    measurements: z
        .array(
            z.object({
                name: z.string().min(1, "Name required"),
                unit: z.string().optional(),
                required: z.boolean(),
            }),
        )
        .optional(),
    features: z
        .array(
            z.object({
                icon: z.string().optional(),
                text: z.string().min(1, "Feature text required"),
            }),
        )
        .optional(),
    catalog_metadata: catalogMetadataSchema.nullish(),
    aliases: z.array(z.string().max(150)).max(100).optional(),
    tax_rate_ids: z.array(z.number()).optional().default([]),
    production_stage_ids: z.array(z.number()).optional().default([]),
});

type FormValues = z.infer<typeof schema>;
type Tab = "content" | "media" | "pricing" | "variants" | "features" | "seo" | "measurements" | "stages" | "bom";

const BASE_TABS: { id: Tab; label: string }[] = [
    { id: "content", label: "Content" },
    { id: "media", label: "Images" },
    { id: "pricing", label: "Pricing" },
    { id: "variants", label: "Variants" },
    { id: "features", label: "Features" },
    { id: "seo", label: "SEO" },
];

const PRODUCTION_TABS: { id: Tab; label: string }[] = [
    { id: "measurements", label: "Measurements" },
    { id: "stages", label: "Production Stages" },
    { id: "bom", label: "Bill of Materials" },
];

// ── SKU generator ─────────────────────────────────────────────────────────────

function generateSku(
    categoryName: string,
    productName: string,
    existingSkus: string[] = [],
): string {
    // Category code - first 3 letters of first word
    const catCode = categoryName
        ? categoryName
              .replace(/[^a-zA-Z\s]/g, "")
              .split(/\s+/)[0]
              .slice(0, 3)
              .toUpperCase()
        : "GEN";

    // Name initials - up to 3 words
    const nameCode = productName
        ? productName
              .replace(/[^a-zA-Z\s]/g, "")
              .split(/\s+/)
              .slice(0, 3)
              .map((w) => w[0])
              .join("")
              .toUpperCase()
        : "PRD";

    const base = `${catCode}-${nameCode}`;

    // Find next sequential number
    let seq = 1;
    while (existingSkus.includes(`${base}-${String(seq).padStart(3, "0")}`)) {
        seq++;
    }

    return `${base}-${String(seq).padStart(3, "0")}`;
}

// ── WYSIWYG editor ────────────────────────────────────────────────────────────

interface RichEditorProps {
    value: string;
    onChange: (html: string) => void;
    placeholder?: string;
    error?: boolean;
    minHeight?: number;
}

function RichEditor({
    value,
    onChange,
    placeholder,
    error,
    minHeight = 160,
}: RichEditorProps) {
    const editor = useEditor({
        extensions: [
            StarterKit,
            Placeholder.configure({
                placeholder: placeholder ?? "Start typing…",
            }),
        ],
        content: value || "",
        onUpdate: ({ editor }) => onChange(editor.getHTML()),
        editorProps: {
            attributes: {
                class: "prose prose-sm max-w-none focus:outline-none px-3 py-2.5",
                style: `min-height: ${minHeight}px`,
            },
        },
    });

    // Sync external value changes (e.g. when form resets)
    useEffect(() => {
        if (editor && value !== undefined) {
            const current = editor.getHTML();
            if (current !== value && (value === "" || value === "<p></p>")) {
                editor.commands.setContent(value);
            }
        }
    }, [value, editor]);

    if (!editor) return null;

    return (
        <div
            className={clsx(
                "border rounded-xl overflow-hidden bg-white transition-colors",
                error
                    ? "border-danger"
                    : "border-surface-200 focus-within:border-brand-400",
            )}
        >
            {/* Toolbar */}
            <div className="flex items-center gap-0.5 px-2 py-1.5 border-b border-line bg-surface-50 flex-wrap">
                {[
                    {
                        title: "Bold",
                        cmd: () => editor.chain().focus().toggleBold().run(),
                        active: editor.isActive("bold"),
                        icon: <span className="font-bold text-sm">B</span>,
                    },
                    {
                        title: "Italic",
                        cmd: () => editor.chain().focus().toggleItalic().run(),
                        active: editor.isActive("italic"),
                        icon: <span className="italic text-sm">I</span>,
                    },
                ].map((btn) => (
                    <button
                        key={btn.title}
                        title={btn.title}
                        type="button"
                        onClick={btn.cmd}
                        className={clsx(
                            "w-7 h-7 rounded flex items-center justify-center transition-colors text-sm",
                            btn.active
                                ? "bg-brand-100 text-brand-700"
                                : "text-surface-500 hover:bg-surface-200",
                        )}
                    >
                        {btn.icon}
                    </button>
                ))}
                <div className="w-px h-4 bg-surface-200 mx-0.5" />
                {[
                    {
                        title: "Bullet list",
                        cmd: () =>
                            editor.chain().focus().toggleBulletList().run(),
                        active: editor.isActive("bulletList"),
                        icon: (
                            <svg
                                className="w-3.5 h-3.5"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={2}
                            >
                                <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    d="M4 6h16M4 10h16M4 14h16M4 18h16"
                                />
                            </svg>
                        ),
                    },
                    {
                        title: "Ordered list",
                        cmd: () =>
                            editor.chain().focus().toggleOrderedList().run(),
                        active: editor.isActive("orderedList"),
                        icon: (
                            <svg
                                className="w-3.5 h-3.5"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={2}
                            >
                                <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    d="M9 5h11M9 12h11M9 19h11M4 5v.01M4 12v.01M4 19v.01"
                                />
                            </svg>
                        ),
                    },
                ].map((btn) => (
                    <button
                        key={btn.title}
                        title={btn.title}
                        type="button"
                        onClick={btn.cmd}
                        className={clsx(
                            "w-7 h-7 rounded flex items-center justify-center transition-colors",
                            btn.active
                                ? "bg-brand-100 text-brand-700"
                                : "text-surface-500 hover:bg-surface-200",
                        )}
                    >
                        {btn.icon}
                    </button>
                ))}
                <div className="w-px h-4 bg-surface-200 mx-0.5" />
                <button
                    title="Clear formatting"
                    type="button"
                    onClick={() =>
                        editor
                            .chain()
                            .focus()
                            .clearNodes()
                            .unsetAllMarks()
                            .run()
                    }
                    className="w-7 h-7 rounded flex items-center justify-center text-surface-400 hover:bg-surface-200 transition-colors text-xs"
                >
                    ✕
                </button>
            </div>
            <EditorContent editor={editor} />
        </div>
    );
}

// ── Sortable image ────────────────────────────────────────────────────────────

function SortableImage({
    image,
    onSetPrimary,
    onDelete,
    onZoom,
}: {
    image: ProductImage;
    onSetPrimary: (id: number) => void;
    onDelete: (id: number) => void;
    onZoom: (image: ProductImage) => void;
}) {
    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({ id: image.id });
    const { can } = usePermissions();
    const canEdit = can("products.edit");
    return (
        <div
            ref={setNodeRef}
            style={{
                transform: CSS.Transform.toString(transform),
                transition,
                opacity: isDragging ? 0.3 : 1,
            }}
            className={clsx(
                // bg-surface-50: product shots are portrait/odd ratios, so the
                // square tile letterboxes them (object-contain). A neutral fill
                // makes that read as deliberate framing rather than a gap.
                "relative rounded-xl overflow-hidden border-2 group aspect-square bg-surface-50",
                image.is_primary ? "border-brand-400" : "border-surface-200",
            )}
        >
            {canEdit && (
            <div
                {...attributes}
                {...listeners}
                className="absolute top-1 left-1 z-10 cursor-grab touch-none opacity-0 group-hover:opacity-100 transition-opacity"
            >
                <div className="w-5 h-5 bg-black/50 rounded flex items-center justify-center">
                    <svg
                        className="w-3 h-3 text-white"
                        fill="currentColor"
                        viewBox="0 0 16 16"
                    >
                        <circle cx="5" cy="4" r="1" />
                        <circle cx="5" cy="8" r="1" />
                        <circle cx="5" cy="12" r="1" />
                        <circle cx="11" cy="4" r="1" />
                        <circle cx="11" cy="8" r="1" />
                        <circle cx="11" cy="12" r="1" />
                    </svg>
                </div>
            </div>
            )}
            <img
                src={image.image_url}
                alt=""
                onClick={() => onZoom(image)}
                className="w-full h-full object-contain cursor-zoom-in"
            />
            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/40 transition-all flex flex-col items-center justify-center gap-1.5">
                {image.is_primary ? (
                    <span className="absolute bottom-1.5 left-1.5 text-2xs bg-brand-500 text-white px-1.5 py-0.5 rounded-full font-medium">
                        Primary
                    </span>
                ) : canEdit ? (
                    <button
                        onClick={() => onSetPrimary(image.id)}
                        className="opacity-0 group-hover:opacity-100 text-2xs bg-white text-surface-700 px-2 py-1 rounded-lg font-medium transition-opacity shadow"
                    >
                        Set primary
                    </button>
                ) : null}
                {/* Zoom trigger - distinct from the image-itself click so it's
                    discoverable even before the user realizes the thumbnail
                    is clickable, and works the same when clicked directly.
                    Bottom-right is the only corner not already occupied:
                    top-left is the drag handle, top-right is delete, and
                    bottom-left is the primary badge / "Set primary" button. */}
                <button
                    onClick={() => onZoom(image)}
                    aria-label="View full image"
                    className="opacity-0 group-hover:opacity-100 w-6 h-6 bg-white/90 rounded-full flex items-center justify-center transition-opacity absolute bottom-1.5 right-1.5"
                >
                    <svg className="w-3.5 h-3.5 text-surface-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607zM10.5 7.5v6m3-3h-6" />
                    </svg>
                </button>
                {canEdit && (
                <button
                    onClick={() => onDelete(image.id)}
                    className="opacity-0 group-hover:opacity-100 w-6 h-6 bg-danger rounded-full flex items-center justify-center transition-opacity absolute top-1.5 right-1.5"
                    aria-label="Close"
                >
                    <svg
                        className="w-3 h-3 text-white"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={3}
                    >
                        <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M6 18L18 6M6 6l12 12"
                        />
                    </svg>
                </button>
                )}
            </div>
        </div>
    );
}

// ── Image zoom modal ──────────────────────────────────────────────────────────
// Full-size preview of a single product image. Uses the shared Modal
// primitive already used throughout this page, sized large with no padding
// around the image itself so it can fill the available space.

function ImageZoomModal({
    images,
    index,
    onNavigate,
    onClose,
}: {
    images: ProductImage[];
    /** Index into `images` of the currently-zoomed image, or null when closed. */
    index: number | null;
    onNavigate: (index: number) => void;
    onClose: () => void;
}) {
    const hasMultiple = images.length > 1;

    const goPrev = useCallback(() => {
        if (index === null) return;
        onNavigate(index === 0 ? images.length - 1 : index - 1);
    }, [index, images.length, onNavigate]);

    const goNext = useCallback(() => {
        if (index === null) return;
        onNavigate(index === images.length - 1 ? 0 : index + 1);
    }, [index, images.length, onNavigate]);

    // Arrow-key navigation while the modal is open - lets the user flip
    // through the whole gallery without touching the mouse. Modal itself
    // already handles Escape-to-close, so we only need Left/Right here.
    useEffect(() => {
        if (index === null) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "ArrowLeft") goPrev();
            else if (e.key === "ArrowRight") goNext();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [index, goPrev, goNext]);

    if (index === null) return null;
    const image = images[index];
    if (!image) return null;

    return (
        <Modal open title="" onClose={onClose} size="lg">
            {/* Negative margins cancel out Modal's fixed body padding
                (px-6 py-5) since title="" suppresses the header entirely and
                this content should sit close to the modal's edges instead of
                floating in a large empty frame. */}
            <div className="relative -mx-6 -my-5 flex items-center justify-center bg-surface-50 p-2 rounded-2xl overflow-hidden">
                {/* Close button - Modal's own header close button only
                    renders when `title` is set, and this modal deliberately
                    has none, so a dedicated one lives here instead. */}
                <button
                    onClick={onClose}
                    aria-label="Close"
                    className="absolute top-2 right-2 w-8 h-8 bg-white/90 hover:bg-white rounded-full flex items-center justify-center shadow transition-colors z-20"
                >
                    <svg className="w-4 h-4 text-surface-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                </button>

                {hasMultiple && (
                    <button
                        onClick={goPrev}
                        aria-label="Previous image"
                        className="absolute left-2 top-1/2 -translate-y-1/2 w-8 h-8 bg-white/90 hover:bg-white rounded-full flex items-center justify-center shadow transition-colors z-10"
                    >
                        <svg className="w-4 h-4 text-surface-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
                        </svg>
                    </button>
                )}

                <img
                    src={image.image_url}
                    alt=""
                    className="max-w-full max-h-[75vh] object-contain rounded-lg"
                />

                {hasMultiple && (
                    <button
                        onClick={goNext}
                        aria-label="Next image"
                        className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 bg-white/90 hover:bg-white rounded-full flex items-center justify-center shadow transition-colors z-10"
                    >
                        <svg className="w-4 h-4 text-surface-700" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                        </svg>
                    </button>
                )}

                {hasMultiple && (
                    <span className="absolute bottom-2 left-1/2 -translate-x-1/2 text-2xs font-medium text-surface-500 bg-white/90 px-2 py-0.5 rounded-full">
                        {index + 1} / {images.length}
                    </span>
                )}
            </div>
        </Modal>
    );
}

// ── Attribute-based variant generator ────────────────────────────────────────

interface AttributeGroup {
    type: string;
    values: string[];
}

interface VariantGeneratorProps {
    open: boolean;
    onClose: () => void;
    productId: number;
    currencies: any[];
    productSku: string;
    productName: string;
    onSaved: () => void;
    /** Product-level prices from the main form — used to pre-fill variant prices */
    productPrices?: { currency_code: string; regular_price: number; sale_price?: number | null; cost_price?: number | null }[];
}

// Colour leads, the rest explains — mirror of the backend
// ProductVariant::composeName (the server is authoritative on save; this is the
// live preview). "White Princes Cassock + Black Piping, Buttons and Pleats".
// The hub keeps only the first few seconds of a clip (backend/config/video.php
// `max_seconds`); kept in step with it here so the owner is told before upload.
const VIDEO_MAX_SECONDS = 6;

/** A local clip's length in seconds, read from its metadata; null if the
 *  browser cannot read it (some .mov files) — the upload still goes ahead. */
function clipSeconds(file: File): Promise<number | null> {
    return new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const v = document.createElement("video");
        let done = false;
        const finish = (n: number | null) => {
            if (done) return;
            done = true;
            URL.revokeObjectURL(url);
            resolve(n);
        };
        v.preload = "metadata";
        v.onloadedmetadata = () => finish(Number.isFinite(v.duration) ? v.duration : null);
        v.onerror = () => finish(null);
        window.setTimeout(() => finish(null), 4000);
        v.src = url;
    });
}

function joinWithAnd(items: string[]): string {
    if (items.length <= 1) return items[0] ?? "";
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const isSizeKey = (k: string) => ["size", "sizes"].includes(k.trim().toLowerCase());
const isColourKey = (k: string) => ["colour", "color"].includes(k.trim().toLowerCase());
const isFeaturesKey = (k: string) => ["features", "feature"].includes(k.trim().toLowerCase());

function composeVariantName(productName: string, attrs: Record<string, string>): string {
    const base = (productName.replace(/\s+[\u2013\u2014-]\s+\S.*$/u, "").trim() || productName.trim());

    // Size is a pick-your-size option, never part of the name.
    const entries = Object.entries(attrs).filter(
        ([k, v]) => typeof v === "string" && v.trim() !== "" && !isSizeKey(k),
    );
    if (entries.length === 0) return base;

    // Features role: the colour colours the features, the garment leads —
    // "White Princes Cassock + Black Piping, Pleats and Buttons".
    const featuresIdx = entries.findIndex(([k]) => isFeaturesKey(k));
    if (featuresIdx >= 0) {
        const colour = entries.find(([k]) => isColourKey(k))?.[1].trim() ?? "";
        const coloured = `${colour} ${entries[featuresIdx][1].trim()}`.trim();
        const extra = entries
            .filter(([k], i) => i !== featuresIdx && !isColourKey(k))
            .map(([, v]) => v.trim());
        return `${base} + ${[coloured, ...extra].join(", ")}`.trim();
    }

    // No features: the colour leads as the body colour.
    const colourIdx = entries.findIndex(([k]) => isColourKey(k));
    const mainIdx = colourIdx >= 0 ? colourIdx : 0;
    const mainValue = entries[mainIdx][1].trim();
    const lead = `${mainValue} ${base}`.trim();

    const groups: { value: string; labels: string[] }[] = [];
    entries.forEach(([label, value], i) => {
        if (i === mainIdx) return;
        const v = value.trim();
        const g = groups.find((x) => x.value === v);
        if (g) g.labels.push(label);
        else groups.push({ value: v, labels: [label] });
    });
    if (groups.length === 0) return lead;

    const parts = groups.map((g) =>
        groups.length === 1 && g.labels.length === 1
            ? g.value
            : `${g.value} ${joinWithAnd(g.labels)}`.trim(),
    );
    return `${lead} + ${parts.join(", ")}`;
}

function VariantGenerator({
    open,
    onClose,
    productId,
    currencies,
    productSku,
    productName,
    onSaved,
    productPrices = [],
}: VariantGeneratorProps) {
    const toast = useToastStore();
    const [attributes, setAttributes] = useState<AttributeGroup[]>([
        { type: "Colour", values: [] },
        { type: "Features", values: [] },
        { type: "Size", values: [] },
    ]);
    const [newAttrType, setNewAttrType] = useState("");
    const [valueInputs, setValueInputs] = useState<Record<string, string>>({});
    const [generatedVariants, setGeneratedVariants] = useState<any[]>([]);
    const [step, setStep] = useState<"attributes" | "prices">("attributes");

    // Role-aware generation:
    //  · Colour and Size are the axes → a variant per colour × size (each a
    //    distinct sellable SKU).
    //  · Features are COLLAPSED into one coloured descriptor (all features take
    //    the colour) — never a cartesian axis, so no "S / Grey / Piping".
    //  · Size is kept out of the name but present as its own attribute + in SKU.
    const combineAttributes = (
        groups: AttributeGroup[],
    ): Record<string, string>[] => {
        const colour = groups.find((g) => isColourKey(g.type) && g.values.length > 0);
        const size = groups.find((g) => isSizeKey(g.type) && g.values.length > 0);
        // Every non-colour, non-size value is a feature; join them once.
        const featureValues = groups
            .filter((g) => !isColourKey(g.type) && !isSizeKey(g.type))
            .flatMap((g) => g.values);
        const featuresText = joinWithAnd(featureValues);

        const colourVals = colour ? colour.values : [""];
        const sizeVals = size ? size.values : [""];
        if (!colour && !size && featureValues.length === 0) return [];

        const out: Record<string, string>[] = [];
        for (const c of colourVals) {
            for (const sz of sizeVals) {
                const combo: Record<string, string> = {};
                if (c) combo["Colour"] = c;
                if (featuresText) combo["Features"] = featuresText;
                if (sz) combo["Size"] = sz;
                out.push(combo);
            }
        }
        return out;
    };

    const combinations = useMemo(
        () => combineAttributes(attributes),
        [attributes],
    );

    const addValue = (attrType: string) => {
        const val = (valueInputs[attrType] ?? "").trim();
        if (!val) return;
        setAttributes((prev) =>
            prev.map((a) =>
                a.type === attrType
                    ? { ...a, values: [...new Set([...a.values, val])] }
                    : a,
            ),
        );
        setValueInputs((prev) => ({ ...prev, [attrType]: "" }));
    };

    const removeValue = (attrType: string, val: string) => {
        setAttributes((prev) =>
            prev.map((a) =>
                a.type === attrType
                    ? { ...a, values: a.values.filter((v) => v !== val) }
                    : a,
            ),
        );
    };

    const removeAttr = (attrType: string) => {
        setAttributes((prev) => prev.filter((a) => a.type !== attrType));
    };

    const addAttrGroup = () => {
        const t = newAttrType.trim();
        if (!t || attributes.some((a) => a.type === t)) return;
        setAttributes((prev) => [...prev, { type: t, values: [] }]);
        setNewAttrType("");
    };

    const goToStep2 = () => {
        if (combinations.length === 0) {
            toast.error(
                "Add at least one attribute value to generate variants.",
            );
            return;
        }
        const variants = combinations.map((attrs, i) => ({
            attrs,
            name: composeVariantName(productName, attrs),
            // SKU carries the axes that vary the stock — colour + size — not the
            // fixed features text.
            sku: `${productSku}-${[attrs["Colour"], attrs["Size"]]
                .filter(Boolean)
                .map((v) => v.slice(0, 3).toUpperCase())
                .join("-")}`,
            is_default: i === 0,
            prices: currencies.map((c) => {
                const productPrice = productPrices.find(
                    (p) => p.currency_code === c.code,
                );
                return {
                    currency_code: c.code,
                    regular_price: productPrice ? Number(productPrice.regular_price) : 0,
                    sale_price: productPrice?.sale_price ? Number(productPrice.sale_price) : null,
                    // No cost: a new variant uses the product's KES cost until it
                    // is given its own (CostBasis), so a later product cost change
                    // reaches it. Copying it here would pin today's figure.
                };
            }),
        }));
        setGeneratedVariants(variants);
        setStep("prices");
    };

    const saveMutation = useMutation({
        mutationFn: async () => {
            for (const v of generatedVariants) {
                await productsApi.createVariant(productId, {
                    sku: v.sku.toUpperCase(),
                    // Server composes the canonical colour-led name from the
                    // product + attributes (ProductVariant::composeName).
                    auto_name: true,
                    attributes: v.attrs,
                    is_default: v.is_default,
                    is_active: true,
                    prices: v.prices,
                });
            }
        },
        onSuccess: () => {
            toast.success(`${generatedVariants.length} variant(s) created.`);
            onSaved();
            onClose();
            setStep("attributes");
            setAttributes([
                { type: "Size", values: [] },
                { type: "Colour", values: [] },
            ]);
            setGeneratedVariants([]);
        },
        onError: (err: ApiError) => toast.error(err.message),
    });

    const PRESET_SIZES = ["XS", "S", "M", "L", "XL", "XXL"];
    const PRESET_COLOURS = ["Black", "White", "Navy", "Red", "Green", "Grey"];

    return (
        <Modal
            open={open}
            onClose={onClose}
            title="Generate Variants from Attributes"
            size="lg"
            footer={
                <>
                    <button
                        onClick={() => {
                            if (step === "prices") setStep("attributes");
                            else onClose();
                        }}
                        className="btn-secondary btn-sm"
                    >
                        {step === "prices" ? "← Back" : "Cancel"}
                    </button>
                    {step === "attributes" ? (
                        <button
                            onClick={goToStep2}
                            className="btn-primary btn-sm"
                            disabled={combinations.length === 0}
                        >
                            Generate {combinations.length} Variant
                            {combinations.length !== 1 ? "s" : ""} →
                        </button>
                    ) : (
                        <button
                            onClick={() => saveMutation.mutate()}
                            disabled={saveMutation.isPending}
                            className="btn-primary btn-sm"
                        >
                            {saveMutation.isPending && (
                                <Spinner
                                    size="xs"
                                    className="border-white/30 border-t-white"
                                />
                            )}
                            Save {generatedVariants.length} Variants
                        </button>
                    )}
                </>
            }
        >
            {step === "attributes" ? (
                <div className="space-y-4">
                    <p className="text-xs text-surface-400 bg-surface-50 rounded-lg px-3 py-2">
                        Define attribute types (Size, Colour, Material…) and
                        their values. All combinations will be generated
                        automatically.
                    </p>

                    {attributes.map((attr) => (
                        <div
                            key={attr.type}
                            className="border border-line rounded-xl p-3 space-y-2"
                        >
                            <div className="flex items-center justify-between">
                                <p className="text-sm font-semibold text-surface-800">
                                    {attr.type}
                                </p>
                                <button
                                    onClick={() => removeAttr(attr.type)}
                                    className="text-xs text-danger hover:underline"
                                >
                                    Remove
                                </button>
                            </div>

                            {/* Preset chips */}
                            {attr.type === "Size" && (
                                <div className="flex gap-1 flex-wrap">
                                    {PRESET_SIZES.map((s) => (
                                        <button
                                            key={s}
                                            type="button"
                                            onClick={() =>
                                                setAttributes((prev) =>
                                                    prev.map((a) =>
                                                        a.type === "Size"
                                                            ? {
                                                                  ...a,
                                                                  values: [
                                                                      ...new Set(
                                                                          [
                                                                              ...a.values,
                                                                              s,
                                                                          ],
                                                                      ),
                                                                  ],
                                                              }
                                                            : a,
                                                    ),
                                                )
                                            }
                                            className={clsx(
                                                "text-xs px-2 py-0.5 rounded-full border transition-colors",
                                                attr.values.includes(s)
                                                    ? "bg-brand-100 border-brand-300 text-brand-700"
                                                    : "border-surface-200 text-surface-500 hover:border-brand-300",
                                            )}
                                        >
                                            {s}
                                        </button>
                                    ))}
                                </div>
                            )}
                            {attr.type === "Colour" && (
                                <div className="flex gap-1 flex-wrap">
                                    {PRESET_COLOURS.map((c) => (
                                        <button
                                            key={c}
                                            type="button"
                                            onClick={() =>
                                                setAttributes((prev) =>
                                                    prev.map((a) =>
                                                        a.type === "Colour"
                                                            ? {
                                                                  ...a,
                                                                  values: [
                                                                      ...new Set(
                                                                          [
                                                                              ...a.values,
                                                                              c,
                                                                          ],
                                                                      ),
                                                                  ],
                                                              }
                                                            : a,
                                                    ),
                                                )
                                            }
                                            className={clsx(
                                                "text-xs px-2 py-0.5 rounded-full border transition-colors",
                                                attr.values.includes(c)
                                                    ? "bg-brand-100 border-brand-300 text-brand-700"
                                                    : "border-surface-200 text-surface-500 hover:border-brand-300",
                                            )}
                                        >
                                            {c}
                                        </button>
                                    ))}
                                </div>
                            )}

                            {/* Current values */}
                            <div className="flex gap-1.5 flex-wrap">
                                {attr.values.map((v) => (
                                    <span
                                        key={v}
                                        className="flex items-center gap-1 text-xs bg-brand-50 text-brand-700 border border-brand-200 px-2 py-0.5 rounded-full"
                                    >
                                        {v}
                                        <button
                                            onClick={() =>
                                                removeValue(attr.type, v)
                                            }
                                            className="text-brand-400 hover:text-brand-700 leading-none"
                                        >
                                            ×
                                        </button>
                                    </span>
                                ))}
                            </div>

                            {/* Add value */}
                            <div className="flex gap-2">
                                <input
                                    className="input text-sm flex-1"
                                    placeholder={`Add ${attr.type.toLowerCase()} value…`}
                                    value={valueInputs[attr.type] ?? ""}
                                    onChange={(e) =>
                                        setValueInputs((prev) => ({
                                            ...prev,
                                            [attr.type]: e.target.value,
                                        }))
                                    }
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                            e.preventDefault();
                                            addValue(attr.type);
                                        }
                                    }}
                                />
                                <button
                                    onClick={() => addValue(attr.type)}
                                    className="btn-secondary btn-sm px-3"
                                >
                                    Add
                                </button>
                            </div>
                        </div>
                    ))}

                    {/* Add attribute type */}
                    <div className="flex gap-2 pt-1">
                        <input
                            className="input text-sm flex-1"
                            placeholder="New attribute type (e.g. Material, Length)…"
                            value={newAttrType}
                            onChange={(e) => setNewAttrType(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                    e.preventDefault();
                                    addAttrGroup();
                                }
                            }}
                        />
                        <button
                            onClick={addAttrGroup}
                            className="btn-secondary btn-sm"
                        >
                            + Add
                        </button>
                    </div>

                    {/* Preview */}
                    {combinations.length > 0 && (
                        <div className="bg-surface-50 rounded-xl p-3 border border-line">
                            <p className="text-xs font-semibold text-surface-500 mb-2">
                                Preview - {combinations.length} variant{combinations.length !== 1 ? "s" : ""}
                                <span className="font-normal text-surface-400"> · colour leads, features are coloured, size is a separate option</span>
                            </p>
                            <div className="flex flex-col gap-1 max-h-28 overflow-y-auto">
                                {combinations.map((combo, i) => (
                                    <span
                                        key={i}
                                        className="text-xs text-surface-600 flex items-center gap-2"
                                    >
                                        <span className="font-medium text-surface-800">{composeVariantName(productName, combo)}</span>
                                        {combo["Size"] && (
                                            <span className="text-2xs bg-white border border-surface-200 text-surface-400 px-1.5 py-0.5 rounded-full shrink-0">
                                                size {combo["Size"]}
                                            </span>
                                        )}
                                    </span>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            ) : (
                <div className="space-y-3">
                    <p className="text-xs text-surface-400 bg-surface-50 rounded-lg px-3 py-2">
                        {hasProductPrice(productPrices)
                            ? "New variants start with the product's price. After saving, edit a variant to give it a custom KES price; its other currencies will update together."
                            : "This product has no price yet. Set starting prices for the new variants below, or set a product price first so variants can follow it."}{" "}
                        SKUs are auto-generated and can be edited below.
                        <span className="block mt-1 text-surface-500">
                            Cost: every variant uses the product's KES cost until you give it its own (edit the variant).
                        </span>
                    </p>
                    <div className="max-h-96 overflow-y-auto space-y-3 pr-1">
                        {generatedVariants.map((v, vi) => (
                            <div
                                key={vi}
                                className="border border-line rounded-xl overflow-hidden"
                            >
                                {/* Merchandising name — colour leads, the rest explains */}
                                <div className="px-3 pt-2 pb-1 bg-surface-50">
                                    <p className="text-sm font-semibold text-surface-800">
                                        {v.name}
                                    </p>
                                </div>
                                <div className="flex items-center gap-3 px-3 py-2 bg-surface-50 border-b border-line">
                                    <div className="flex gap-1 flex-wrap flex-1">
                                        {Object.entries(v.attrs).map(
                                            ([k, val]) => (
                                                <span
                                                    key={k}
                                                    className="text-xs bg-white border border-surface-200 text-surface-600 px-1.5 py-0.5 rounded"
                                                >
                                                    {String(val)}
                                                </span>
                                            ),
                                        )}
                                        {vi === 0 && (
                                            <span className="text-2xs bg-brand-100 text-brand-600 px-1.5 py-0.5 rounded-full">
                                                Default
                                            </span>
                                        )}
                                    </div>
                                    <input
                                        className="input text-xs font-mono w-40 py-1"
                                        value={v.sku}
                                        onChange={(e) =>
                                            setGeneratedVariants((prev) =>
                                                prev.map((x, i) =>
                                                    i === vi
                                                        ? {
                                                              ...x,
                                                              sku: e.target.value.toUpperCase(),
                                                          }
                                                        : x,
                                                ),
                                            )
                                        }
                                    />
                                </div>
                                <div
                                    className="grid gap-2 px-3 py-2"
                                    style={{
                                        gridTemplateColumns: `repeat(${currencies.length * 3}, 1fr)`,
                                    }}
                                >
                                    {currencies.map((c: any, ci: number) => (
                                        <div key={c.code} className="contents">
                                            <div
                                                className="col-span-3 text-xs font-mono font-semibold text-surface-500 pb-0.5 border-b border-surface-50"
                                                style={{
                                                    gridColumn: `${ci * 3 + 1} / ${ci * 3 + 4}`,
                                                }}
                                            >
                                                {c.code}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                                <div
                                    className="grid px-3 pb-2.5"
                                    style={{
                                        gridTemplateColumns: `repeat(${currencies.length}, 1fr)`,
                                        gap: "8px",
                                    }}
                                >
                                    {(() => {
                                        const baseCur = currencies.find((c: any) => c.is_base || c.is_default);
                                        const baseRate = (baseCur?.exchange_rate ?? 1) as number;
                                        return currencies.map((c: any, ci: number) => {
                                            const isBase = c.is_base || c.is_default;
                                            const thisRate = (c.exchange_rate ?? 1) as number;
                                            return (
                                                <div key={c.code} className={`space-y-1 rounded p-1.5 ${isBase ? "bg-brand-50 border border-brand-200" : ""}`}>
                                                    <p className={`text-2xs font-mono font-semibold ${isBase ? "text-brand-600" : "text-surface-400"}`}>
                                                        {c.code}{isBase && <span className="ml-1 normal-case font-normal">★</span>}
                                                    </p>
                                                    <input
                                                        className="input text-xs py-1"
                                                        type="number"
                                                        step="0.01"
                                                        min="0"
                                                        placeholder="Price"
                                                        disabled={hasProductPrice(productPrices)}
                                                        title={hasProductPrice(productPrices) ? "New variants use the product's price. Edit a variant after saving to set a custom price." : undefined}
                                                        value={v.prices[ci]?.regular_price ?? ""}
                                                        onChange={(e) => {
                                                            const newVal = Number(e.target.value);
                                                            setGeneratedVariants((prev) =>
                                                                prev.map((x, i) => {
                                                                    if (i !== vi) return x;
                                                                    let newPrices = x.prices.map((p: any, j: number) =>
                                                                        j === ci ? { ...p, regular_price: newVal } : p
                                                                    );
                                                                    // If this is base currency, auto-convert others
                                                                    if (isBase && baseRate > 0) {
                                                                        newPrices = newPrices.map((p: any, j: number) => {
                                                                            if (j === ci) return p;
                                                                            const otherRate = (currencies[j].exchange_rate ?? 1) as number;
                                                                            if (otherRate > 0) {
                                                                                return { ...p, regular_price: Math.round((newVal / baseRate) * otherRate * 100) / 100 };
                                                                            }
                                                                            return p;
                                                                        });
                                                                    }
                                                                    return { ...x, prices: newPrices };
                                                                })
                                                            );
                                                        }}
                                                    />
                                                </div>
                                            );
                                        });
                                    })()}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </Modal>
    );
}

// ── Edit single variant modal ─────────────────────────────────────────────────

const variantSchema = z.object({
    sku: z.string().min(1, "SKU required"),
    variant_name: z.string().min(1, "Name required"),
    attributes: z.record(z.string()),
    weight: z.coerce.number().min(0).nullable().optional(),
    is_default: z.boolean(),
    is_active: z.boolean(),
    prices: z
        .array(
            z.object({
                currency_code: z.string(),
                regular_price: z.coerce.number().min(0),
                sale_price: z.coerce.number().min(0).nullable().optional(),
                cost_price: z.coerce.number().min(0).nullable().optional(),
            }),
        )
        .min(1),
});
type VariantForm = z.infer<typeof variantSchema>;

// ── Variant image gallery ────────────────────────────────────────────────────
// Each colourway showcases its own look. The first (or starred) image is the
// variant's hero on the storefront; the rest fill its gallery. Scoped entirely
// to this variant — independent of the product's generic photos.

function VariantImagesSection({
    productId,
    variant,
    onChanged,
}: {
    productId: number;
    variant: ProductVariant;
    onChanged: () => void;
}) {
    const toast = useToastStore();
    const [images, setImages] = useState<ProductImage[]>(variant.images ?? []);
    const [uploading, setUploading] = useState(false);
    const fileRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        setImages(variant.images ?? []);
    }, [variant.id]);

    const upload = useCallback(
        async (files: FileList) => {
            setUploading(true);
            try {
                const { smartCompressImage } = await import("@/utils/compressImage");
                const optimized = await Promise.all(
                    Array.from(files).map((f) => smartCompressImage(f).catch(() => f)),
                );
                const res = await productsApi.uploadVariantImages(productId, variant.id, optimized);
                setImages((prev) => [...prev, ...res.images]);
                toast.success(`${res.images.length} image(s) added to ${variant.variant_name}.`);
                onChanged();
            } catch (e: any) {
                toast.error(e.message ?? "Upload failed.");
            } finally {
                setUploading(false);
                if (fileRef.current) fileRef.current.value = "";
            }
        },
        [productId, variant.id, variant.variant_name, toast, onChanged],
    );

    const setPrimary = useCallback(
        async (imageId: number) => {
            await productsApi.setPrimaryImage(productId, imageId);
            setImages((prev) => prev.map((img) => ({ ...img, is_primary: img.id === imageId })));
            onChanged();
        },
        [productId, onChanged],
    );

    const remove = useCallback(
        async (imageId: number) => {
            await productsApi.deleteImage(productId, imageId);
            setImages((prev) => {
                const next = prev.filter((img) => img.id !== imageId);
                // Mirror the server: if the hero went, promote the first survivor.
                if (!next.some((i) => i.is_primary) && next[0]) next[0].is_primary = true;
                return [...next];
            });
            onChanged();
        },
        [productId, onChanged],
    );

    return (
        <div>
            <div className="flex items-center justify-between mb-2">
                <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider">
                    Images
                    <span className="ml-1.5 normal-case font-normal text-surface-400">
                        shown for this colourway on the website
                    </span>
                </p>
                <span className="text-2xs text-surface-400">{images.length} photo{images.length === 1 ? "" : "s"}</span>
            </div>

            <div className="grid grid-cols-4 sm:grid-cols-5 gap-2">
                {images
                    .slice()
                    .sort((a, b) => (b.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0) || a.sort_order - b.sort_order)
                    .map((img) => (
                        <div
                            key={img.id}
                            className={clsx(
                                "relative group aspect-square rounded-lg overflow-hidden border-2 bg-surface-50",
                                img.is_primary ? "border-brand-500" : "border-line",
                            )}
                        >
                            <img
                                src={img.thumbnail_url || img.image_url}
                                alt={img.alt_text ?? ""}
                                className="w-full h-full object-contain"
                            />
                            {img.is_primary && (
                                <span className="absolute top-1 left-1 text-2xs font-bold bg-brand-500 text-white px-1 py-0.5 rounded">
                                    Hero
                                </span>
                            )}
                            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1.5">
                                {!img.is_primary && (
                                    <button
                                        type="button"
                                        onClick={() => setPrimary(img.id)}
                                        title="Make hero image"
                                        className="w-7 h-7 rounded-full bg-white/90 flex items-center justify-center hover:bg-white"
                                    >
                                        <svg className="w-3.5 h-3.5 text-brand-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.196-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.783-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z" />
                                        </svg>
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => remove(img.id)}
                                    title="Remove image"
                                    className="w-7 h-7 rounded-full bg-white/90 flex items-center justify-center hover:bg-white"
                                >
                                    <svg className="w-3.5 h-3.5 text-danger" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                    </svg>
                                </button>
                            </div>
                        </div>
                    ))}

                {/* Upload tile */}
                <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    disabled={uploading}
                    className="aspect-square rounded-lg border-2 border-dashed border-surface-200 flex flex-col items-center justify-center gap-1 text-surface-400 hover:border-brand-300 hover:text-brand-500 transition-colors disabled:opacity-50"
                >
                    {uploading ? (
                        <Spinner size="xs" />
                    ) : (
                        <>
                            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                            </svg>
                            <span className="text-2xs font-medium">Add</span>
                        </>
                    )}
                </button>
            </div>

            <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                className="hidden"
                onChange={(e) => e.target.files?.length && upload(e.target.files)}
            />
        </div>
    );
}

function EditVariantModal({
    open,
    onClose,
    productId,
    editing,
    currencies,
    onSaved,
    productPrices = [],
}: {
    open: boolean;
    onClose: () => void;
    productId: number;
    editing: ProductVariant;
    currencies: any[];
    onSaved: () => void;
    /** Product-level prices — used to pre-fill when a variant has no price set for a currency */
    productPrices?: { currency_code: string; regular_price: number; sale_price?: number | null; cost_price?: number | null }[];
}) {
    const toast = useToastStore();
    const [priceMode, setPriceMode] = useState<VariantPriceMode>("inherit");
    const [customKesPrice, setCustomKesPrice] = useState("");
    const [acknowledgeSaleRemoval, setAcknowledgeSaleRemoval] = useState(false);
    const [priceError, setPriceError] = useState<string | null>(null);
    // Cost is need-to-know (products.view_cost). Without it the API sends no
    // cost_price and ignores one on save, so the box would only ever be empty.
    const { can } = usePermissions();
    const canSeeCost = can("products.view_cost");
    // The owner's 5% rule on sale prices — the GLOBAL ceiling, never a role's
    // till limit (null for the super_admin).
    const discountCap = usePromotionCap();
    const capRef  = useRef(discountCap);
    capRef.current = discountCap;
    const formRef = useRef<any>(null);
    const form = useForm<VariantForm>({
        resolver: withSalePriceCap(
            zodResolver(variantSchema),
            () => capRef.current,
            () => formRef.current?.formState?.defaultValues?.prices as any,
        ),
        mode: "onSubmit",
        reValidateMode: "onSubmit",
        defaultValues: {
            sku: "",
            variant_name: "",
            attributes: {},
            weight: null,
            is_default: false,
            is_active: true,
            prices: [],
        },
    });
    formRef.current = form;
    const {
        register,
        handleSubmit,
        watch,
        setValue,
        getValues,
        reset,
        formState: { errors },
    } = form;

    useEffect(() => {
        if (!open) return;
        const mode = editing.price_override_mode === "custom" ? "custom" : "inherit";
        const kesPrice = editing.prices?.find((p) => p.currency_code === "KES")?.regular_price;
        setPriceMode(mode);
        setCustomKesPrice(mode === "custom" && kesPrice != null ? String(kesPrice) : "");
        setAcknowledgeSaleRemoval(false);
        setPriceError(null);
        reset({
            sku: editing.sku,
            variant_name: editing.variant_name,
            attributes: editing.attributes ?? {},
            weight: editing.weight ?? null,
            is_default: editing.is_default,
            is_active: editing.is_active,
            prices: currencies.map((c) => {
                const p = editing.prices?.find(
                    (x) => x.currency_code === c.code,
                );
                // Fall back to product-level price when the variant has no
                // price for this currency (e.g. newly added currency).
                const fallback = productPrices.find(
                    (x) => x.currency_code === c.code,
                );
                return {
                    currency_code: c.code,
                    // A row at 0 is "no price" (the hub converts one at sale time):
                    // shown blank with the automatic figure as its hint, never "0".
                    regular_price: (() => {
                        const v = p ? Number(p.regular_price) : fallback ? Number(fallback.regular_price) : 0;
                        return v > 0 ? v : (null as unknown as number);
                    })(),
                    sale_price: p
                        ? (p.sale_price != null ? Number(p.sale_price) : null)
                        : (fallback?.sale_price != null ? Number(fallback.sale_price) : null),
                    // Cost: the variant's own KES cost only. Blank means it
                    // uses the product's (CostBasis) — copying the product's
                    // figure in here would pin it, and a later product cost
                    // change would no longer reach this variant. Other
                    // currencies never hold a cost.
                    cost_price: c.code === COST_CURRENCY && p?.cost_price != null
                        ? Number(p.cost_price)
                        : null,
                };
            }),
        });
    }, [editing, open]);

    const mutation = useMutation({
        mutationFn: ({ values: v, priceOverride }: { values: VariantForm; priceOverride?: VariantPriceDecision }) =>
            productsApi.updateVariant(productId, editing.id, {
                sku: v.sku.toUpperCase(),
                variant_name: v.variant_name,
                attributes: v.attributes,
                weight: v.weight ?? null,
                is_default: v.is_default,
                is_active: v.is_active,
                ...(priceOverride ? { price_override: priceOverride } : {}),
                prices: withCostOnKesOnly(v.prices.map((p) => ({
                    ...p,
                    sale_price: p.sale_price ?? null,
                    cost_price: p.cost_price ?? null,
                }))),
            }),
        onSuccess: (res) => {
            // Phase 3C: a price change past the maker's band waits for approval.
            if (waitsForApproval(res)) toast.info(res.message);
            else toast.success("Variant updated.");
            onSaved();
            onClose();
        },
        onError: (err: ApiError) => toast.error(err.message),
    });

    const attrs = watch("attributes") ?? {};
    const originalMode: VariantPriceMode = editing.price_override_mode === "custom" ? "custom" : "inherit";
    const originalKesRaw = editing.prices?.find((p) => p.currency_code === "KES")?.regular_price;
    const originalKes = originalKesRaw != null && Number.isFinite(Number(originalKesRaw)) ? Number(originalKesRaw) : null;
    const parentKesPrice = productPrices.find((p) => p.currency_code === "KES")?.regular_price;
    const hasParentKesPrice = Number(parentKesPrice) > 0;
    const legacyVariantPricing = usesLegacyVariantPrices(originalMode, productPrices);
    const hasVariantSale = hasVariantPriceSale(editing.prices ?? [], productPrices, originalMode);
    const saveVariant = (values: VariantForm) => {
        if (legacyVariantPricing) {
            setPriceError(null);
            mutation.mutate({ values });
            return;
        }
        const result = variantPriceDecision({
            mode: priceMode,
            originalMode,
            kesText: customKesPrice,
            originalKes,
            hasSale: hasVariantSale,
            acknowledgeSaleRemoval,
        });
        if (result.error) {
            setPriceError(result.error);
            return;
        }
        if (result.decision?.mode === "custom" && !hasParentKesPrice) {
            setPriceError("Set a product KES price before creating a custom variant price.");
            return;
        }
        setPriceError(null);
        mutation.mutate({ values, priceOverride: result.decision });
    };

    // The product's KES cost — what this variant uses while its own is blank.
    const productKesCostRaw = productPrices.find((x) => x.currency_code === COST_CURRENCY)?.cost_price;
    const productKesCost = productKesCostRaw != null && Number.isFinite(Number(productKesCostRaw)) ? Number(productKesCostRaw) : null;
    const kesIdx = currencies.findIndex((c: any) => c.code === COST_CURRENCY);
    const ownKesCostRaw = kesIdx >= 0 ? watch(`prices.${kesIdx}.cost_price` as any) : null;
    const ownKesCost = ownKesCostRaw === null || ownKesCostRaw === undefined || ownKesCostRaw === "" || !Number.isFinite(Number(ownKesCostRaw))
        ? null : Number(ownKesCostRaw);
    const effectiveKesCost = ownKesCost ?? productKesCost;

    return (
        <Modal
            open={open}
            onClose={onClose}
            title={`Edit - ${editing?.variant_name}`}
            size="md"
            footer={
                <>
                    <button onClick={onClose} className="btn-secondary btn-sm">
                        Cancel
                    </button>
                    <button
                        onClick={handleSubmit(saveVariant)}
                        disabled={mutation.isPending}
                        className="btn-primary btn-sm"
                    >
                        {mutation.isPending && (
                            <Spinner
                                size="xs"
                                className="border-white/30 border-t-white"
                            />
                        )}
                        Save
                    </button>
                </>
            }
        >
            <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                    <Field label="SKU" error={errors.sku?.message} required>
                        <FieldInput
                            className={`input font-mono uppercase ${errors.sku ? "input-error" : ""}`}
                            {...register("sku")}
                        />
                    </Field>
                    <Field label="Variant Name">
                        <FieldInput
                            className="input"
                            {...register("variant_name")}
                        />
                    </Field>
                </div>

                {/* Images — the colourway's own showcase */}
                <VariantImagesSection
                    productId={productId}
                    variant={editing}
                    onChanged={onSaved}
                />

                {/* Attributes */}
                <div>
                    <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-2">
                        Attributes
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        {Object.entries(attrs).map(([k, v]) => (
                            <Field key={k} label={k}>
                                <FieldInput
                                    className="input text-sm"
                                    value={String(v)}
                                    onChange={(e) =>
                                        setValue("attributes", {
                                            ...attrs,
                                            [k]: e.target.value,
                                        })
                                    }
                                />
                            </Field>
                        ))}
                    </div>
                </div>

                {/* Pricing */}
                <div>
                    <div className="flex items-center justify-between mb-2">
                        <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider">
                            Pricing
                        </p>
                    </div>
                    {legacyVariantPricing ? (
                        <p className="mb-3 rounded-lg bg-surface-50 px-3 py-2 text-xs text-surface-600">
                            This product has no price yet, so you can edit this variant's starting prices below.
                            Set a product KES price to use the automatic custom-price and inheritance options.
                        </p>
                    ) : (<fieldset className="mb-3 space-y-2 rounded-lg border border-line bg-surface-50 p-3">
                        <legend className="px-1 text-xs font-semibold text-surface-700">Selling price</legend>
                        <label className="flex items-start gap-2 text-sm text-surface-700">
                            <input type="radio" name="variant-price-mode" checked={priceMode === "inherit"}
                                onChange={() => { setPriceMode("inherit"); setPriceError(null); }} />
                            <span>Use product price <span className="block text-xs text-surface-500">Follows the product's price and sale, including future changes.</span></span>
                        </label>
                        <label className="flex items-start gap-2 text-sm text-surface-700">
                            <input type="radio" name="variant-price-mode" checked={priceMode === "custom"}
                                onChange={() => { setPriceMode("custom"); setPriceError(null); }} />
                            <span>Set a custom price for this variant</span>
                        </label>
                        {priceMode === "custom" && (
                            <div className="space-y-2 pl-5">
                                <Field label="Custom price (KES)" error={priceError ?? undefined} required>
                                    <FieldInput className={`input text-sm w-full ${priceError ? "input-error" : ""}`}
                                        type="text" inputMode="decimal" value={customKesPrice}
                                        onChange={(e) => { setCustomKesPrice(e.target.value); setPriceError(null); }}
                                        placeholder="Enter price in KES" />
                                </Field>
                                <p className="text-xs text-surface-500">Other currencies update using the configured exchange rates when this change takes effect. Current prices remain in place while approval is pending. Separate product-wide promotions may still apply.</p>
                                {hasVariantSale && (
                                    <label className="flex items-start gap-2 text-xs text-surface-700">
                                        <input type="checkbox" checked={acknowledgeSaleRemoval} onChange={(e) => setAcknowledgeSaleRemoval(e.target.checked)} />
                                        <span>I understand the existing sale price and schedule for this variant will be removed when the custom price takes effect.</span>
                                    </label>
                                )}
                            </div>
                        )}
                        {priceMode === "inherit" && originalMode === "custom" && (
                            <p className="pl-5 text-xs text-surface-500">Saving restores the product's current price and sale for this variant.</p>
                        )}
                    </fieldset>)}
                    <p className="mb-2 text-xs text-surface-500">{legacyVariantPricing ? "Variant prices" : "Current saved prices"}{canSeeCost ? " and variant cost" : ""}</p>
                    {currencies.map((currency, i) => {
                        const baseCur  = baseOf(currencies);
                        const isBase   = currency.code === baseCur?.code;
                        const rate     = rateOf(currency, baseCur);
                        const fromCode = !isBase && currency.priced_from && currency.priced_from !== baseCur?.code ? currency.priced_from : null;

                        // Typing a price fills the rows that follow it, the
                        // hub's way (autoPrice): KES fills every other row; a
                        // row the rand is priced from (USD) fills the rand.
                        // A row can still be typed over by hand afterwards.
                        // Selling prices are changed together through the KES decision above.
                        const followsProduct = !legacyVariantPricing;
                        const regReg  = register(`prices.${i}.regular_price`);
                        const saleReg = register(`prices.${i}.sale_price`);
                        // A price is saved to the cent in every currency (the
                        // server rounds it too) — show it on leaving the box.
                        const wholeOnBlur = (field: "regular_price" | "sale_price") => () => {
                            if (isBase) return;
                            const v = getValues(`prices.${i}.${field}` as any) as any;
                            if (v === "" || v == null || Number.isNaN(Number(v))) return;
                            if (price(Number(v)) !== Number(v)) setValue(`prices.${i}.${field}` as any, price(Number(v)) as any, { shouldDirty: true });
                        };
                        const cascade = (field: "regular_price" | "sale_price") => () => {
                            const rows = getValues("prices") ?? [];
                            const amounts: Record<string, number | null> = Object.fromEntries(
                                currencies.map((c: any, j: number) => [c.code, (rows[j]?.[field] as any) === "" || rows[j]?.[field] == null ? null : Number(rows[j][field])]),
                            );
                            followers(currency.code, currencies).forEach((code) => {
                                const j = currencies.findIndex((c: any) => c.code === code);
                                if (j < 0) return;
                                const next = autoPrice(code, amounts, currencies);
                                if (next === null && rateOf(currencies[j], baseCur) === null) return;   // no rate: leave it to be typed
                                amounts[code] = next;
                                setValue(`prices.${j}.${field}` as any, next as any, { shouldDirty: true });
                            });
                        };
                        // What this row comes to on its own — shown when it is blank.
                        const pricesNow = watch("prices") ?? [];
                        const auto = isBase ? null : autoPrice(currency.code, Object.fromEntries(
                            currencies.map((c: any, j: number) => [c.code, pricesNow[j]?.regular_price == null || (pricesNow[j]?.regular_price as any) === "" ? null : Number(pricesNow[j].regular_price)]),
                        ), currencies);
                        const rateText = isBase ? "Default" : rate === null
                            ? "No rate set — type it"
                            : fromCode
                                ? `from ${fromCode} · 1 ${fromCode} = ${(convertPrice(1, fromCode, currency.code, currencies) ?? 0).toFixed(2)}`
                                : `1 ${baseCur?.code} = ${(rate / (rateOf(baseCur, baseCur) ?? 1)).toFixed(4)}`;

                        return (
                            <div
                                key={currency.code}
                                className={`rounded-lg p-2.5 mb-2 ${isBase ? "bg-brand-50 border border-brand-200" : "bg-surface-50"}`}
                            >
                                <div className="flex items-baseline justify-between gap-2 mb-1.5">
                                    <span className={`text-sm font-mono font-semibold ${isBase ? "text-brand-700" : "text-surface-700"}`}>{currency.code}</span>
                                    <span className={`text-2xs truncate ${rate === null && !isBase ? "text-amber-700" : isBase ? "text-brand-500" : "text-surface-400"}`}>{rateText}</span>
                                </div>
                                <div className={`grid gap-2 ${canSeeCost ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-2"}`}>
                                    <Field label="Regular">
                                        <FieldInput
                                            className="input text-sm w-full min-w-0"
                                            type="text"
                                            inputMode="decimal"
                                            {...regReg}
                                            readOnly={followsProduct}
                                            aria-readonly={followsProduct}
                                            tabIndex={followsProduct ? -1 : undefined}
                                            style={followsProduct ? { opacity: 0.6 } : undefined}
                                            placeholder={auto !== null ? `auto ${auto.toLocaleString("en-KE", { maximumFractionDigits: 2 })}` : "-"}
                                            onChange={(e) => { regReg.onChange(e); cascade("regular_price")(); }}
                                            onBlur={(e) => { regReg.onBlur(e); wholeOnBlur("regular_price")(); }}
                                        />
                                    </Field>
                                    <Field
                                        label="Sale"
                                        error={(errors as any).prices?.[i]?.sale_price?.message}
                                        hint={discountCap !== null ? `${discountCapHint(discountCap)} under regular` : undefined}
                                    >
                                        <FieldInput
                                            className="input text-sm w-full min-w-0"
                                            type="text"
                                            inputMode="decimal"
                                            {...saleReg}
                                            readOnly={followsProduct}
                                            aria-readonly={followsProduct}
                                            tabIndex={followsProduct ? -1 : undefined}
                                            style={followsProduct ? { opacity: 0.6 } : undefined}
                                            onChange={(e) => { saleReg.onChange(e); cascade("sale_price")(); }}
                                            onBlur={(e) => { saleReg.onBlur(e); wholeOnBlur("sale_price")(); }}
                                            placeholder="-"
                                        />
                                    </Field>
                                    {canSeeCost && (currency.code === COST_CURRENCY ? (
                                    <Field label="Cost" className="col-span-2 sm:col-span-1" hint={ownKesCost === null && productKesCost !== null ? "Blank = uses the product's cost" : undefined}>
                                        <FieldInput
                                            className="input text-sm w-full min-w-0"
                                            type="text"
                                            inputMode="decimal"
                                            // A cleared box is "no cost of its own" (null), never 0 —
                                            // z.coerce would turn "" into a 0 that shadows the product's cost.
                                            {...register(`prices.${i}.cost_price`, { setValueAs: (v: any) => (v === "" || v === null || v === undefined ? null : Number(v)) })}
                                            placeholder={productKesCost !== null ? `${kesFmt(productKesCost)} (product)` : "-"}
                                        />
                                    </Field>
                                    ) : (
                                    <Field label="Cost" className="col-span-2 sm:col-span-1">
                                        <ConvertedCost kesCost={effectiveKesCost} code={currency.code} currencies={currencies} inherited={ownKesCost === null && productKesCost !== null} />
                                    </Field>
                                    ))}
                                </div>
                            </div>
                        );
                    })}
                </div>

                <div className="flex gap-4 pt-2 border-t border-line">
                    <Toggle
                        checked={watch("is_default")}
                        onChange={(v) => setValue("is_default", v)}
                        label="Default"
                        description=""
                    />
                    <Toggle
                        checked={watch("is_active")}
                        onChange={(v) => setValue("is_active", v)}
                        label="Active"
                        description=""
                    />
                </div>
            </div>
        </Modal>
    );
}

// ── Measurements Tab ─────────────────────────────────────────────────────────

interface MeasurementField {
    name: string;
    unit?: string;
    required: boolean;
}

// ── Production Stages tab ─────────────────────────────────────────────────────
// Which stages this product's orders pass through. A keyholder never visits
// Embroidery; a chasuble does. No selection = every active stage (the default
// every product had before templates existed).

function ProductionStagesTab({
    selected,
    onChange,
}: {
    selected: number[];
    onChange: (ids: number[]) => void;
}) {
    const { data: stages, isLoading } = useQuery<{ id: number; name: string; order: number; active?: boolean; default_assignee_mode?: string; default_assignee_name?: string | null }[]>({
        queryKey: ["production-stages"],
        queryFn: () => get<any>("/v1/admin/product-stages"),
        select: (d: any) => [...(Array.isArray(d) ? d : d?.data ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
        staleTime: 60_000,
    });

    const toggle = (id: number) =>
        onChange(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);

    if (isLoading) return <div className="flex justify-center py-10"><Spinner /></div>;
    const list = stages ?? [];

    return (
        <div className="space-y-4">
            <div className="flex items-start justify-between gap-4 flex-wrap">
                <div>
                    <h3 className="text-sm font-bold text-surface-900">Production Stages</h3>
                    <p className="text-xs text-surface-500 mt-1 max-w-xl">
                        Pick the stages this product actually needs — its production orders will carry
                        only these, in this order, and tailors unlock them one after another.
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <button type="button" onClick={() => onChange(list.map((s) => s.id))}
                        className="text-2xs font-bold text-brand-700 bg-brand-50 border border-brand-200 rounded-full px-2.5 py-1 hover:bg-brand-100 transition-colors">
                        Select all
                    </button>
                    <button type="button" onClick={() => onChange([])}
                        className="text-2xs font-bold text-surface-500 bg-surface-100 border border-surface-200 rounded-full px-2.5 py-1 hover:bg-surface-200 transition-colors">
                        Clear
                    </button>
                </div>
            </div>

            {selected.length === 0 && (
                <div className="text-xs text-surface-600 bg-brand-50 border border-brand-100 rounded-xl px-3 py-2">
                    No stages selected — orders for this product will go through <b>all</b> active stages.
                </div>
            )}

            <div className="space-y-1.5">
                {list.map((stage) => {
                    const on = selected.includes(stage.id);
                    // Position among the SELECTED stages, in catalogue order — this is
                    // the sequence the order's tasks will actually be stamped with.
                    const seq = on
                        ? list.filter((s) => selected.includes(s.id)).findIndex((s) => s.id === stage.id) + 1
                        : null;
                    return (
                        <label key={stage.id}
                            className={clsx(
                                "flex items-center gap-3 px-3 py-2.5 rounded-xl border cursor-pointer transition-colors",
                                on ? "bg-brand-50/60 border-brand-200" : "bg-white border-surface-200 hover:border-surface-300",
                            )}>
                            <input type="checkbox" checked={on} onChange={() => toggle(stage.id)}
                                className="w-4 h-4 rounded border-surface-300 text-brand-600 focus:ring-brand-400" />
                            <span className={clsx("w-6 h-6 rounded-full flex items-center justify-center text-2xs font-bold shrink-0",
                                on ? "bg-brand-600 text-white" : "bg-surface-100 text-surface-400")}>
                                {on ? seq : "·"}
                            </span>
                            <span className={clsx("text-sm flex-1 min-w-0", on ? "font-semibold text-surface-900" : "text-surface-500")}>
                                {stage.name}
                            </span>
                            {/* Who does it by default, set in Setup → Production Stages. */}
                            {(stage.default_assignee_mode === "order_creator" || stage.default_assignee_mode === "person") && (
                                <span className="shrink-0 max-w-[50%] truncate text-2xs text-surface-500">
                                    {stage.default_assignee_mode === "order_creator"
                                        ? "Whoever serves the customer"
                                        : (stage.default_assignee_name || "Person no longer available")}
                                </span>
                            )}
                        </label>
                    );
                })}
            </div>
            <p className="text-2xs text-surface-400">
                The running order follows the stage catalogue (Setup → Production Stages). Changing the
                catalogue later doesn't re-order production already on the floor. Who does each stage is
                set there too, once for every product.
            </p>
        </div>
    );
}

function MeasurementsTab({
    measurements,
    onChange,
}: {
    measurements: MeasurementField[];
    onChange: (m: MeasurementField[]) => void;
}) {
    const toast = useToastStore();
    const [newName, setNewName] = useState("");
    const [newUnit, setNewUnit] = useState("");
    const [newRequired, setNewRequired] = useState(true);

    const addField = () => {
        const name = newName.trim();
        if (!name) return;
        if (measurements.some((m) => m.name.toLowerCase() === name.toLowerCase())) return;
        onChange([...measurements, { name, unit: newUnit.trim() || undefined, required: newRequired }]);
        setNewName("");
        setNewUnit("");
        setNewRequired(true);
    };

    const removeField = (i: number) => {
        onChange(measurements.filter((_, idx) => idx !== i));
    };

    const updateField = (i: number, patch: Partial<MeasurementField>) => {
        onChange(measurements.map((m, idx) => (idx === i ? { ...m, ...patch } : m)));
    };

    const COMMON_MEASUREMENTS = [
        { name: "Chest", unit: "Inches" },
        { name: "Waist", unit: "Inches" },
        { name: "Hips", unit: "Inches" },
        { name: "Shoulder Width", unit: "Inches" },
        { name: "Sleeve Length", unit: "Inches" },
        { name: "Back Length", unit: "Inches" },
        { name: "Inseam", unit: "Inches" },
        { name: "Neck", unit: "Inches" },
        { name: "Thigh", unit: "Inches" },
        { name: "Height", unit: "Inches" },
    ];

    const unaddedCommon = COMMON_MEASUREMENTS.filter(
        (c) => !measurements.some((m) => m.name.toLowerCase() === c.name.toLowerCase()),
    );

    // Standard clergy tailoring sheets. These behave as a GENDER SELECTOR, not
    // additive quick-adds: Men and Ladies share seven fields, so appending only
    // skipped the shared ones and dropped the 3-4 new fields at the bottom of a
    // long list — off-screen on a phone, so tapping "Ladies" felt dead. Tapping
    // now LOADS that gender's sheet: shared fields keep their config, the other
    // gender's exclusive fields are cleared, and any custom fields are kept.
    const GENDER_SHEETS: Record<"Men" | "Ladies", string[]> = {
        Men: ["Neck", "Shoulders", "Sleeves", "Wrist", "Arm Hole", "Upper Arm",
            "Chest", "Stomach", "Shirt Length", "Full Length"],
        Ladies: ["Neck", "Shoulders", "Sleeves", "Wrist", "Arm Hole", "Upper Arm",
            "Bodice", "Waist", "Hips", "Blouse Length", "Full Length"],
    };
    // Every name governed by a gender sheet — anything else the user typed is a
    // custom field and must survive a gender switch.
    const sheetNames = new Set(
        [...GENDER_SHEETS.Men, ...GENDER_SHEETS.Ladies].map((n) => n.toLowerCase()),
    );
    // Which gender is currently loaded — a sheet is "active" when every one of
    // its fields is present. Drives the tab highlight.
    const hasWholeSheet = (g: "Men" | "Ladies") => {
        const names = new Set(measurements.map((m) => m.name.toLowerCase()));
        return GENDER_SHEETS[g].every((n) => names.has(n.toLowerCase()));
    };
    const activeGender: "Men" | "Ladies" | null =
        hasWholeSheet("Men") && !hasWholeSheet("Ladies") ? "Men"
        : hasWholeSheet("Ladies") && !hasWholeSheet("Men") ? "Ladies"
        : null;

    const applyGenderSheet = (g: "Men" | "Ladies") => {
        if (activeGender === g) return; // already loaded — no-op, but harmless
        const byName = new Map(measurements.map((m) => [m.name.toLowerCase(), m]));
        // Reuse the existing field object for shared names so the user's unit /
        // required tweaks carry across the switch.
        const sheet: MeasurementField[] = GENDER_SHEETS[g].map(
            (n) => byName.get(n.toLowerCase()) ?? { name: n, unit: "Inches", required: true },
        );
        // Preserve custom fields (not part of either standard sheet), in order.
        const custom = measurements.filter((m) => !sheetNames.has(m.name.toLowerCase()));
        onChange([...sheet, ...custom]);
        toast.success(`${g}'s measurement sheet loaded — ${GENDER_SHEETS[g].length} fields`);
    };

    return (
        <div className="space-y-3">
            {/* Header */}
            <div className="card">
                <div className="card-header">
                    <h3 className="text-sm font-semibold text-surface-900">
                        Measurement Fields
                    </h3>
                    <p className="text-xs text-surface-400 mt-0.5">
                        Pre-configure the measurements needed for this product. At the POS, when
                        a sales user marks an item as Made-to-Order, they will be prompted to fill
                        in these fields before placing the order for production.
                    </p>
                </div>

                {/* Gender sheet — a selector: tapping LOADS that gender's sheet */}
                <div className="px-4 pt-3 pb-3 border-b border-line">
                    <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-2">
                        Gender sheet
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                        {(["Men", "Ladies"] as const).map((g) => {
                            const active = activeGender === g;
                            return (
                                <button
                                    key={g}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => applyGenderSheet(g)}
                                    className={clsx(
                                        "text-sm px-4 py-2 rounded-xl border font-semibold transition-colors",
                                        active
                                            ? "border-brand-500 bg-brand-600 text-white shadow-sm"
                                            : "border-brand-300 text-brand-700 bg-brand-50 hover:bg-brand-100 active:bg-brand-200",
                                    )}
                                >
                                    {active && "✓ "}{g}
                                </button>
                            );
                        })}
                        <span className="text-2xs text-surface-400 self-center ml-1 max-w-[220px] leading-snug">
                            Loads the standard {GENDER_SHEETS.Men.length}/{GENDER_SHEETS.Ladies.length}-field sheet. Switching keeps any custom fields you added.
                        </span>
                    </div>
                </div>

                {/* Quick-add common */}
                {unaddedCommon.length > 0 && (
                    <div className="px-4 pb-3 border-b border-line">
                        <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-2">
                            Quick add — individual field
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                            {unaddedCommon.map((c) => (
                                <button
                                    key={c.name}
                                    type="button"
                                    onClick={() =>
                                        onChange([
                                            ...measurements,
                                            { name: c.name, unit: c.unit, required: true },
                                        ])
                                    }
                                    className="text-xs px-2.5 py-1 rounded-full border border-surface-200 text-surface-600 hover:border-brand-300 hover:text-brand-700 hover:bg-brand-50 transition-colors"
                                >
                                    + {c.name}
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {/* Existing fields */}
                <div className="divide-y divide-line">
                    {measurements.length === 0 ? (
                        <div className="px-4 py-8 text-center text-sm text-surface-400">
                            No measurement fields yet. Add from the quick-add list above or define a custom one below.
                        </div>
                    ) : (
                        measurements.map((m, i) => (
                            <div
                                key={i}
                                className="flex items-center gap-3 px-4 py-2.5 group hover:bg-surface-50/50"
                            >
                                <div className="flex-1 min-w-0">
                                    <input
                                        className="input text-sm py-1"
                                        value={m.name}
                                        onChange={(e) =>
                                            updateField(i, { name: e.target.value })
                                        }
                                        placeholder="Measurement name"
                                    />
                                </div>
                                <div className="w-24">
                                    <input
                                        className="input text-sm py-1"
                                        value={m.unit ?? ""}
                                        onChange={(e) =>
                                            updateField(i, {
                                                unit: e.target.value || undefined,
                                            })
                                        }
                                        placeholder="Unit (cm)"
                                    />
                                </div>
                                <label className="flex items-center gap-1.5 text-xs text-surface-600 shrink-0 cursor-pointer select-none">
                                    <input
                                        type="checkbox"
                                        className="accent-brand-500"
                                        checked={m.required}
                                        onChange={(e) =>
                                            updateField(i, { required: e.target.checked })
                                        }
                                    />
                                    Required
                                </label>
                                <button
                                    type="button"
                                    onClick={() => removeField(i)}
                                    className="w-6 h-6 rounded-full flex items-center justify-center text-surface-500 hover:text-danger hover:bg-danger-light transition-colors opacity-0 group-hover:opacity-100"
                                    aria-label="Close"
                                >
                                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                    </svg>
                                </button>
                            </div>
                        ))
                    )}
                </div>

                {/* Add custom field */}
                <div className="px-4 py-3 border-t border-line bg-surface-50/50">
                    <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-2">
                        Custom field
                    </p>
                    <div className="flex items-center gap-2">
                        <input
                            className="input text-sm flex-1"
                            placeholder="Field name (e.g. Ankle Width)"
                            value={newName}
                            onChange={(e) => setNewName(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                    e.preventDefault();
                                    addField();
                                }
                            }}
                        />
                        <input
                            className="input text-sm w-24"
                            placeholder="Unit"
                            value={newUnit}
                            onChange={(e) => setNewUnit(e.target.value)}
                        />
                        <label className="flex items-center gap-1.5 text-xs text-surface-600 shrink-0 cursor-pointer">
                            <input
                                type="checkbox"
                                className="accent-brand-500"
                                checked={newRequired}
                                onChange={(e) => setNewRequired(e.target.checked)}
                            />
                            Required
                        </label>
                        <button
                            type="button"
                            onClick={addField}
                            disabled={!newName.trim()}
                            className="btn-secondary btn-sm disabled:opacity-40"
                        >
                            Add
                        </button>
                    </div>
                </div>
            </div>

            {/* Preview */}
            {measurements.length > 0 && (
                <div className="card">
                    <div className="card-header">
                        <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider">
                            POS Preview - what the sales team will see
                        </p>
                    </div>
                    <div className="card-body">
                        <div className="grid grid-cols-2 gap-3">
                            {measurements.map((m) => (
                                <div key={m.name}>
                                    <label className="block text-xs font-medium text-surface-600 mb-1">
                                        {m.name}
                                        {m.unit && (
                                            <span className="ml-1 text-surface-400">
                                                ({m.unit})
                                            </span>
                                        )}
                                        {m.required && (
                                            <span className="ml-1 text-danger">*</span>
                                        )}
                                    </label>
                                    <div className="input text-sm py-1.5 text-surface-500 italic">
                                        Enter value…
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// ── Cost: one figure, on the KES row ─────────────────────────────────────────
// What an item costs us is kept ONCE, in shillings, on the KES price row (the
// product's, or the variant's — a variant with none uses the product's). COGS,
// the reports and the cost-change bands all read that one figure; the server
// drops a cost sent on any other currency's row (PriceRowWriter). So the other
// rows SHOW the cost converted at their rate and never hold one of their own.
// The form used to send cost_price on every row — null, or a figure loaded
// from an old USD/ZMW row — and from Phase 3C every such save was refused with
// "Cost is kept on the KES price row only."
const COST_CURRENCY = "KES";

/** The KES cost stated in another currency at its pricing rate — the same
 *  conversion the regular-price cascade uses. null when it cannot be stated. */
function convertCost(kesCost: number | null | undefined, code: string, currencies: any[]): number | null {
    if (kesCost === null || kesCost === undefined || !Number.isFinite(Number(kesCost))) return null;
    const base = currencies.find((c: any) => c.is_base || c.is_default);
    const kes  = configuredRate(currencies.find((c: any) => c.code === COST_CURRENCY), base);
    const rate = configuredRate(currencies.find((c: any) => c.code === code), base);
    if (kes === null || rate === null) return null;

    return Math.round((Number(kesCost) / kes) * rate * 100) / 100;
}

/** Price rows as the API should receive them: cost_price on the KES row only. */
function withCostOnKesOnly<T extends { currency_code: string; cost_price?: number | null }>(prices: T[]): T[] {
    return prices.map((p) => {
        if (p.currency_code === COST_CURRENCY) return p;
        const { cost_price: _dropped, ...rest } = p;
        return rest as T;
    });
}

const kesFmt = (v: number) => v.toLocaleString("en-KE", { maximumFractionDigits: 2 });

/** The read-only cost on a non-KES row: "≈ GBP 7.37 · from KES 1,100". */
function ConvertedCost({ kesCost, code, currencies, inherited }: {
    kesCost: number | null | undefined; code: string; currencies: any[]; inherited?: boolean;
}) {
    const converted = convertCost(kesCost, code, currencies);
    const hasKes    = kesCost !== null && kesCost !== undefined && Number.isFinite(Number(kesCost));

    return (
        <div
            className="input text-sm bg-surface-50 text-surface-600 cursor-default select-text flex flex-col justify-center leading-tight min-h-[2.25rem]"
            aria-readonly="true"
            title={`Cost is kept in ${COST_CURRENCY} only — change it on the ${COST_CURRENCY} row`}
        >
            {!hasKes ? (
                <span className="text-surface-400">— set on the {COST_CURRENCY} row</span>
            ) : converted === null ? (
                <span className="text-amber-700 text-xs">No {code} rate · {COST_CURRENCY} {kesFmt(Number(kesCost))}</span>
            ) : (
                <>
                    <span className="tabular-nums">≈ {code} {kesFmt(converted)}</span>
                    <span className="text-2xs text-surface-400">
                        from {COST_CURRENCY} {kesFmt(Number(kesCost))}{inherited ? " (product)" : ""}
                    </span>
                </>
            )}
        </div>
    );
}

// ── PriceRows ─────────────────────────────────────────────────────────────────
// All currency price rows rendered together so the base row can hold refs to
// the other rows' inputs and update them directly via DOM — zero re-renders,
// zero focus loss.
/**
 * A currency's rate, or null when nobody has actually set one.
 *
 * currencies.exchange_rate DEFAULTs to 1.0, so a NON-base row still sitting at
 * exactly 1.0 is an unconfigured row and not a peg — the same rule the server
 * applies in CurrencyPricing and MetricEngine. It matters twice as much here:
 * cascading through a 1.0 would fill USD with the shilling figure, which is
 * precisely the mislabelled pricing the hub was just cleaned of.
 */
function configuredRate(currency: any, baseCurrency: any): number | null {
    const rate = Number(currency?.exchange_rate ?? 0);
    if (!(rate > 0)) return null;
    if (currency?.code === baseCurrency?.code) return rate;

    return Math.abs(rate - 1) < 1e-9 ? null : rate;
}

/**
 * A money box that can be typed in AND written to.
 *
 * It has to be both, and that is the whole difficulty. `type="number"` blanks
 * its own .value halfway through a decimal — "28000." reads as "" — so binding
 * one straight to form state deletes the digits as they are typed. Uncontrolled
 * dodges that but then never shows a value written by anything else, which is
 * why the cascade below used to reach into sibling DOM nodes. So: hold the raw
 * text locally, publish the parsed number upward, and adopt an incoming value
 * only when this field is not the one being typed into.
 *
 * text + inputMode="decimal" rather than type="number": it keeps the value
 * unsanitised so a half-typed decimal survives, and it is what raises the
 * numeric keypad on a phone instead of a full QWERTY for a price.
 */
function MoneyInput({
    value, onValue, onBlur, name, inputRef, placeholder, className,
}: {
    value: number | string | null | undefined;
    onValue: (v: number | null) => void;
    onBlur?: () => void;
    name?: string;
    inputRef?: (el: HTMLInputElement | null) => void;
    placeholder?: string;
    className?: string;
}) {
    const asText = (v: number | string | null | undefined) =>
        v === null || v === undefined || v === "" ? "" : String(v);

    const [text, setText] = useState(() => asText(value));
    const typing = useRef(false);

    useEffect(() => {
        if (typing.current) return;   // never fight the person at the keyboard
        const next = asText(value);
        setText((prev) =>
            (prev.trim() === "" && next.trim() === "") || Number(prev) === Number(next)
                ? prev
                : next,
        );
    }, [value]);

    return (
        <FieldInput
            className={className ?? "input"}
            type="text"
            inputMode="decimal"
            placeholder={placeholder}
            name={name}
            ref={inputRef}
            value={text}
            onFocus={() => { typing.current = true; }}
            onBlur={() => { typing.current = false; onBlur?.(); }}
            onChange={(e) => {
                // digits and a single decimal point
                const raw = e.target.value.replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1");
                setText(raw);
                onValue(raw === "" ? null : Number(raw));
            }}
        />
    );
}

const PriceRows = React.memo(function PriceRows({
    fields,
    currencies,
    baseCurrency,
    control,
    setValue,
    onRecalculate,
}: {
    fields: any[];
    currencies: any[];
    baseCurrency: any;
    control: any;
    setValue: (name: any, value: any, opts?: any) => void;
    onRecalculate: (i: number) => void;
}) {
    const baseRate = Number(baseCurrency?.exchange_rate ?? 1);
    // Cost Price shows only to products.view_cost holders — the API strips
    // cost_price for everyone else and leaves the stored value untouched.
    const { can } = usePermissions();
    const canSeeCost = can("products.view_cost");
    // The one cost (KES row), watched so every other row's converted figure
    // follows it as it is typed.
    const kesIdx  = fields.findIndex((f: any) => f.currency_code === COST_CURRENCY);
    const kesCost = useWatch({ control, name: `prices.${Math.max(kesIdx, 0)}.cost_price` as any }) as unknown as number | null | undefined;
    // The owner's 5% rule on sale prices — the GLOBAL ceiling, never a role's
    // till limit (null for the super_admin).
    const discountCap = usePromotionCap();

    // Typing a price in the default currency fills in every other currency.
    //
    // This used to hold refs to the sibling <input> nodes, set .value on them
    // and dispatch a synthetic "input" event to tell react-hook-form. It was
    // keyed by the CURRENCIES index while the refs were stored by the FIELDS
    // index, so the moment those two arrays disagreed it wrote into the wrong
    // box or nothing at all — and because the inputs were uncontrolled, form
    // state and what you could see were free to drift apart anyway. Ask the
    // form to change instead of reaching around it: setValue is the mechanism
    // that exists for this, and the inputs below are controlled, so the value
    // it writes is the value on screen and the value that saves.
    // …and a row the rand is priced from (USD) fills the rand, the hub's
    // way (autoPrice: from currencies.priced_from, else KES; never through
    // an unset 1.0 rate), exact to the cent (owner, 2026-10-30).
    const cascade = useCallback((changed: string, field: "regular_price" | "sale_price", amount: number | null) => {
        const blank = amount === null || !Number.isFinite(amount) || amount === 0;
        const amounts: Record<string, number | null> = { [changed]: blank ? null : amount };

        followers(changed, currencies).forEach((code) => {
            const idx = fields.findIndex((f: any) => f.currency_code === code);
            if (idx < 0) return;
            // No rate to convert with: leave the field alone rather than copy
            // the shilling figure into it under another currency's label.
            if (rateOf(currencies.find((c: any) => c.code === code), baseCurrency) === null || !(baseRate > 0)) return;
            const next = blank && changed === baseCurrency?.code
                ? (field === "sale_price" ? null : 0)
                : autoPrice(code, amounts, currencies);
            if (next === null && changed !== baseCurrency?.code) return;   // its source was cleared: leave it
            amounts[code] = next;
            setValue(`prices.${idx}.${field}`, next ?? (field === "sale_price" ? null : 0), { shouldDirty: true });
        });
    }, [fields, currencies, baseCurrency, baseRate, setValue]);

    return (
        <>
        {fields.map((field, i) => {
            const currency = currencies.find((c: any) => c.code === field.currency_code);
            const isBase   = field.currency_code === baseCurrency?.code;
            const rate     = configuredRate(currency, baseCurrency);
            const rateLabel = !isBase && baseCurrency
                ? (rate === null
                    ? `No ${field.currency_code} rate set — type this price yourself`
                    : `Rate: 1 ${baseCurrency.code} = ${(rate / baseRate).toFixed(4)} ${field.currency_code}`)
                : null;

            return (
                <div
                    // Keyed by CURRENCY, never field.id. In react-hook-form
                    // 7.76, setValue on a nested path (prices.1.regular_price)
                    // also notifies the parent field array, and useFieldArray
                    // answers by REGENERATING every row's id. Since #309 the
                    // default-currency cascade below calls setValue on every
                    // other row on each keystroke — so all three rows got new
                    // keys, React remounted them, and the input being typed
                    // into was destroyed: one character in, focus gone, and
                    // the rest landed nowhere or half a price was saved.
                    // A currency appears once and rows are never added or
                    // reordered here, so the code is a stable key.
                    key={field.currency_code}
                    className={`border rounded-xl overflow-hidden ${isBase ? "border-brand-300 ring-1 ring-brand-200" : "border-line"}`}
                >
                    <div className={`flex items-center justify-between px-4 py-2.5 border-b ${isBase ? "bg-brand-50 border-brand-200" : "bg-surface-50 border-line"}`}>
                        <div className="flex items-center gap-2">
                            <span className={`text-sm font-bold font-mono ${isBase ? "text-brand-700" : "text-surface-900"}`}>
                                {field.currency_code}
                            </span>
                            <span className="text-xs text-surface-500">{(currency as any)?.name}</span>
                            {isBase && (
                                <span className="text-2xs font-semibold bg-brand-500 text-white px-2 py-0.5 rounded-full">
                                    Default currency
                                </span>
                            )}
                            {rateLabel && (
                                <span className={`text-2xs px-2 py-0.5 rounded-full ${rate === null ? "text-amber-700 bg-amber-50" : "text-surface-400 bg-surface-100"}`}>
                                    {rateLabel}
                                </span>
                            )}
                        </div>
                        {!isBase && rate !== null && (
                            <button type="button" className="text-2xs text-brand-500 hover:text-brand-700 hover:underline" onClick={() => onRecalculate(i)}>
                                ↺ Recalculate from {(currency as any)?.priced_from && (currency as any).priced_from !== baseCurrency?.code ? (currency as any).priced_from : baseCurrency?.code}
                            </button>
                        )}
                    </div>
                    <div className="grid grid-cols-1 gap-3 px-4 py-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                        <Field label="Regular Price" required>
                            <Controller control={control} name={`prices.${i}.regular_price`}
                                render={({ field: f }) => (
                                    <MoneyInput
                                        name={f.name} inputRef={f.ref}
                                        onBlur={() => { f.onBlur(); if (!isBase && f.value != null && price(Number(f.value)) !== Number(f.value)) f.onChange(price(Number(f.value))); }}
                                        value={f.value}
                                        onValue={(v) => {
                                            f.onChange(v ?? 0);
                                            cascade(field.currency_code, "regular_price", v);
                                        }}
                                    />
                                )}
                            />
                        </Field>
                        <Field label="Sale Price" hint={discountCap !== null ? `${discountCapHint(discountCap)} under regular` : undefined}>
                            <Controller control={control} name={`prices.${i}.sale_price`}
                                render={({ field: f, fieldState }) => (
                                    <>
                                        <MoneyInput
                                            name={f.name} inputRef={f.ref} placeholder="-"
                                            onBlur={() => { f.onBlur(); if (!isBase && f.value != null && price(Number(f.value)) !== Number(f.value)) f.onChange(price(Number(f.value))); }}
                                            value={f.value}
                                            onValue={(v) => {
                                                f.onChange(v);
                                                cascade(field.currency_code, "sale_price", v);
                                            }}
                                        />
                                        {fieldState.error?.message && (
                                            <p className="text-2xs text-danger mt-1">{fieldState.error.message}</p>
                                        )}
                                    </>
                                )}
                            />
                        </Field>
                        {canSeeCost && (field.currency_code === COST_CURRENCY ? (
                        <Field label="Cost Price" hint="Kept in KES only — the other currencies show it converted">
                            <Controller control={control} name={`prices.${i}.cost_price`}
                                render={({ field: f }) => (
                                    <MoneyInput
                                        name={f.name} inputRef={f.ref} onBlur={f.onBlur} placeholder="-"
                                        value={f.value}
                                        onValue={f.onChange}
                                    />
                                )}
                            />
                        </Field>
                        ) : (
                        <Field label="Cost Price">
                            <ConvertedCost kesCost={kesIdx >= 0 ? kesCost : null} code={field.currency_code} currencies={currencies} />
                        </Field>
                        ))}
                        <Field label="Sale From">
                            <Controller control={control} name={`prices.${i}.sale_start_date`}
                                render={({ field: f }) => (
                                    <FieldInput className="input text-xs" type="date"
                                        name={f.name} ref={f.ref} defaultValue={f.value ?? ""}
                                        onBlur={f.onBlur} onChange={f.onChange}
                                    />
                                )}
                            />
                        </Field>
                        <Field label="Sale Until">
                            <Controller control={control} name={`prices.${i}.sale_end_date`}
                                render={({ field: f }) => (
                                    <FieldInput className="input text-xs" type="date"
                                        name={f.name} ref={f.ref} defaultValue={f.value ?? ""}
                                        onBlur={f.onBlur} onChange={f.onChange}
                                    />
                                )}
                            />
                        </Field>
                    </div>
                </div>
            );
        })}
        </>
    );
});

// ── Features Tab ──────────────────────────────────────────────────────────────
// Selling-point features shown on the storefront product page (icon + label),
// e.g. "24K gold-plated brass", "Free engraving available". Managed like the
// variants list: add / edit / reorder / remove.

interface Feature { icon?: string; text: string; }

const FEATURE_ICON_SUGGESTIONS = ["✨", "🪙", "🎁", "📏", "🛡️", "✂️", "🚚", "♻️", "⭐", "💎", "🧵", "✦"];

function CatalogMetadataEditor({ value, onChange }: {
    value: CatalogMetadata;
    onChange: (value: CatalogMetadata) => void;
}) {
    const fieldClass = "w-full rounded-lg border border-surface-200 px-3 py-2";
    return (
        <section className="mt-6 space-y-4 rounded-xl border border-surface-200 p-5">
            <h3 className="font-semibold">Catalogue and sales details</h3>
            <p className="text-sm text-surface-500">Shared by sales channels. Leave unknown details empty.</p>
            <div className="grid gap-4 md:grid-cols-2">
                {(["family_key", "family_name", "selling_unit"] as const).map((key) => (
                    <label key={key} className="space-y-1 text-sm">
                        <span>{{family_key: "Family identifier", family_name: "Family name", selling_unit: "Selling unit"}[key]}</span>
                        <input className={fieldClass} value={value[key] ?? ""} maxLength={key === "selling_unit" ? 50 : key === "family_key" ? 100 : 150}
                            onChange={(e) => onChange({ ...value, [key]: e.target.value || null })} />
                    </label>
                ))}
                <label className="space-y-1 text-sm">
                    <span>Pieces per selling unit</span>
                    <input className={fieldClass} type="number" min={1} max={1000000}
                        value={value.units_per_sale ?? ""}
                        onChange={(e) => onChange({ ...value, units_per_sale: e.target.value ? Number(e.target.value) : null })} />
                </label>
            </div>
            <label className="block space-y-1 text-sm">
                <span>Family search aliases (one per line)</span>
                <textarea className={fieldClass} rows={3} value={(value.family_aliases ?? []).join("\n")}
                    onChange={(e) => onChange({ ...value, family_aliases: e.target.value.split("\n") })} />
            </label>
            <div className="space-y-2">
                <h4 className="text-sm font-medium">Included products</h4>
                <div className="grid grid-cols-[1fr_1fr_auto] gap-2 text-xs text-surface-500">
                    <span>Product ID</span><span>Quantity included</span><span className="invisible">Remove</span>
                </div>
                {(value.included_items ?? []).map((item, index) => (
                    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2" key={index}>
                        <input className={fieldClass} aria-label="Included product ID" type="number" min={1} value={item.product_id || ""}
                            onChange={(e) => onChange({ ...value, included_items: value.included_items!.map((row, i) => i === index ? { ...row, product_id: Number(e.target.value) } : row) })} />
                        <input className={fieldClass} aria-label="Included quantity" type="number" min={1} value={item.quantity}
                            onChange={(e) => onChange({ ...value, included_items: value.included_items!.map((row, i) => i === index ? { ...row, quantity: Number(e.target.value) } : row) })} />
                        <button type="button" onClick={() => onChange({ ...value, included_items: value.included_items!.filter((_, i) => i !== index) })}>Remove</button>
                    </div>
                ))}
                <button type="button" className="text-sm underline" onClick={() => onChange({ ...value, included_items: [...(value.included_items ?? []), { product_id: 0, quantity: 1 }] })}>Add included product ID</button>
            </div>
            <div className="space-y-2">
                <h4 className="text-sm font-medium">Related products</h4>
                <div className="grid grid-cols-[1fr_1fr_auto] gap-2 text-xs text-surface-500">
                    <span>Product ID</span><span>Relationship</span><span className="invisible">Remove</span>
                </div>
                {(value.related_products ?? []).map((item, index) => (
                    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2" key={index}>
                        <input className={fieldClass} aria-label="Related product ID" type="number" min={1} value={item.product_id || ""}
                            onChange={(e) => onChange({ ...value, related_products: value.related_products!.map((row, i) => i === index ? { ...row, product_id: Number(e.target.value) } : row) })} />
                        <select className={fieldClass} aria-label="Relationship" value={item.relationship}
                            onChange={(e) => onChange({ ...value, related_products: value.related_products!.map((row, i) => i === index ? { ...row, relationship: e.target.value as typeof item.relationship } : row) })}>
                            <option value="companion">Companion</option><option value="alternative">Alternative</option><option value="upgrade">Upgrade</option>
                        </select>
                        <button type="button" onClick={() => onChange({ ...value, related_products: value.related_products!.filter((_, i) => i !== index) })}>Remove</button>
                    </div>
                ))}
                <button type="button" className="text-sm underline" onClick={() => onChange({ ...value, related_products: [...(value.related_products ?? []), { product_id: 0, relationship: "companion" }] })}>Add related product ID</button>
            </div>
        </section>
    );
}

function FeaturesTab({ features, onChange }: { features: Feature[]; onChange: (f: Feature[]) => void }) {
    const update = (i: number, patch: Partial<Feature>) =>
        onChange(features.map((f, idx) => (idx === i ? { ...f, ...patch } : f)));
    const remove = (i: number) => onChange(features.filter((_, idx) => idx !== i));
    const move = (i: number, dir: -1 | 1) => {
        const j = i + dir;
        if (j < 0 || j >= features.length) return;
        const next = features.slice();
        [next[i], next[j]] = [next[j], next[i]];
        onChange(next);
    };

    return (
        <div className="space-y-3">
            <div className="card">
                <div className="card-header">
                    <h3 className="text-sm font-semibold text-surface-900">Features</h3>
                    <p className="text-xs text-surface-400 mt-0.5">
                        Selling points shown on the product page — an icon and a short line each
                        (e.g. “24K gold-plated brass”, “Free engraving available”). Order top-to-bottom = display order.
                    </p>
                </div>
                <div className="p-4 space-y-2">
                    {features.length === 0 ? (
                        <div className="px-4 py-8 text-center text-sm text-surface-400">
                            No features yet. Add the highlights that sell this product.
                        </div>
                    ) : (
                        features.map((f, i) => (
                            <div key={i} className="flex items-center gap-2">
                                <input className="input w-14 text-center text-lg py-1.5" value={f.icon ?? ""}
                                    onChange={(e) => update(i, { icon: e.target.value })} placeholder="✨" aria-label="Icon" maxLength={2} />
                                <input className="input flex-1 text-sm" value={f.text}
                                    onChange={(e) => update(i, { text: e.target.value })} placeholder="e.g. 24K gold-plated brass" />
                                <div className="flex items-center gap-0.5 shrink-0">
                                    <button type="button" onClick={() => move(i, -1)} disabled={i === 0}
                                        className="w-7 h-7 rounded-lg text-surface-400 hover:text-surface-700 hover:bg-surface-100 disabled:opacity-30" aria-label="Move up">↑</button>
                                    <button type="button" onClick={() => move(i, 1)} disabled={i === features.length - 1}
                                        className="w-7 h-7 rounded-lg text-surface-400 hover:text-surface-700 hover:bg-surface-100 disabled:opacity-30" aria-label="Move down">↓</button>
                                    <button type="button" onClick={() => remove(i)}
                                        className="w-7 h-7 rounded-lg text-surface-400 hover:text-danger hover:bg-danger/10" aria-label="Remove">✕</button>
                                </div>
                            </div>
                        ))
                    )}
                    <button type="button" onClick={() => onChange([...features, { icon: "✨", text: "" }])}
                        className="w-full text-sm font-semibold text-brand-600 border border-dashed border-brand-300 rounded-xl py-2.5 hover:bg-brand-50 transition-colors">
                        + Add feature
                    </button>
                    {features.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                            <span className="text-2xs text-surface-400 self-center mr-1">Quick icons:</span>
                            {FEATURE_ICON_SUGGESTIONS.map((em) => (
                                <button key={em} type="button"
                                    onClick={() => {
                                        const idx = features.findIndex((x) => !x.icon);
                                        if (idx >= 0) update(idx, { icon: em });
                                        else onChange([...features, { icon: em, text: "" }]);
                                    }}
                                    className="w-8 h-8 rounded-lg border border-surface-200 hover:border-brand-300 hover:bg-brand-50 text-lg leading-none">
                                    {em}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            </div>
            {/* Live preview — mirrors the storefront's icon + line feature rows */}
            {features.some((f) => f.text.trim()) && (
                <div className="card">
                    <div className="card-header"><h3 className="text-sm font-semibold text-surface-900">Preview</h3></div>
                    <div className="p-4 divide-y divide-line">
                        {features.filter((f) => f.text.trim()).map((f, i) => (
                            <div key={i} className="flex items-center gap-3 py-3">
                                <span className="w-9 h-9 rounded-full bg-surface-900 text-white flex items-center justify-center text-base shrink-0">{f.icon || "✦"}</span>
                                <span className="text-sm font-medium text-surface-800">{f.text}</span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

// ── Cost proposals (Phase 3C) ────────────────────────────────────────────────
// The procurement manager owns cost but not the catalogue (products.edit_cost
// without products.edit), so the product form is read-only for them. This is
// their one write: a KES cost per price row, proposed — at once within 5%,
// otherwise it waits for finance (and the super admin above 25%).
function CostProposalPanel({ product }: { product: { id: number; prices?: { id?: number; currency_code: string; cost_price: number | null; product_variant_id: number | null }[]; variants?: { id: number; variant_name: string; prices?: { id?: number; currency_code: string; cost_price: number | null; product_variant_id: number | null }[] }[] } }) {
    const toast = useToastStore();
    const qc = useQueryClient();
    const rows = [
        ...(product.prices ?? []).filter((p) => p.currency_code === "KES" && p.id).map((p) => ({ id: Number(p.id), label: "Product", cost: p.cost_price })),
        ...(product.variants ?? []).flatMap((v) => (v.prices ?? [])
            .filter((p) => p.currency_code === "KES" && p.id)
            .map((p) => ({ id: Number(p.id), label: v.variant_name, cost: p.cost_price }))),
    ];
    const [values, setValues] = useState<Record<number, string>>({});

    const propose = useMutation({
        mutationFn: (row: { id: number; value: string }) =>
            proposeChange({ event: "product_cost_change", subject_id: row.id, changes: { cost_price: row.value === "" ? null : Number(row.value) } }),
        onSuccess: (res) => {
            if (res.proposal && res.proposal.status !== "applied") toast.info(res.message);
            else toast.success(res.message);
            qc.invalidateQueries({ queryKey: [PROPOSALS_QUERY_KEY] });
            qc.invalidateQueries({ queryKey: ["product", String(product.id)] });
            setValues({});
        },
        onError: (e: ApiError) => toast.error(e.message),
    });

    if (rows.length === 0) {
        return <p className="text-xs text-surface-500">This product has no KES price row yet, so it has nowhere to keep a cost.</p>;
    }

    return (
        <div className="rounded-xl border border-line bg-surface-50/50 p-4 space-y-3">
            <div>
                <h4 className="text-sm font-semibold text-surface-800">Cost (KES)</h4>
                <p className="text-xs text-surface-400 mt-0.5">
                    Within 5% of the cost 24 hours ago it applies at once; more needs approval from finance
                    (and the super admin above 25%).
                </p>
            </div>
            {rows.map((r) => (
                <div key={r.id} className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <label className="flex-1 min-w-0">
                        <span className="label">{r.label} — now {r.cost == null ? "no cost" : `KES ${Number(r.cost).toLocaleString("en-KE", { minimumFractionDigits: 2 })}`}</span>
                        <input
                            className="input"
                            type="number"
                            min={0}
                            step="0.01"
                            value={values[r.id] ?? ""}
                            placeholder={r.cost == null ? "" : String(r.cost)}
                            onChange={(e) => setValues((v) => ({ ...v, [r.id]: e.target.value }))}
                        />
                    </label>
                    <button
                        type="button"
                        className="btn-secondary btn-sm shrink-0"
                        disabled={propose.isPending || (values[r.id] ?? "") === ""}
                        onClick={() => propose.mutate({ id: r.id, value: values[r.id] ?? "" })}
                    >
                        Propose cost
                    </button>
                </div>
            ))}
        </div>
    );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function ProductFormPage() {
    const { id } = useParams<{ id: string }>();
    const navigate = useNavigate();
    const toast = useToastStore();
    const qc = useQueryClient();
    const isEditing = !!id && id !== "new";
    const { can } = usePermissions();
    // Save maps to products.create when adding a new product, products.edit
    // when saving changes to an existing one - matches the route gates in
    // routes/api.php exactly. Image/variant management all sit behind
    // products.edit regardless of mode.
    // Publishing is its own key, and a person without "Edit Any Product"
    // changes only what they added (server: App\Support\ProductEditGate; the
    // product says so in can_edit).
    const canPublish = can("products.publish");

    const [activeTab, setActiveTab] = useState<Tab>("content");
    const [measurementDirty, setMeasurementDirty] = useState(false);
    const [images, setImages] = useState<ProductImage[]>([]);
    const [zoomedIndex, setZoomedIndex] = useState<number | null>(null);
    const [variantGenerator, setVariantGenerator] = useState(false);
    const [editingVariant, setEditingVariant] = useState<ProductVariant | null>(
        null,
    );
    const [deletingVariant, setDeletingVariant] =
        useState<ProductVariant | null>(null);
    const [uploading, setUploading] = useState(false);
    const [videoUrl, setVideoUrl] = useState<string | null>(null);
    const [videoBusy, setVideoBusy] = useState(false);
    const [videoConverting, setVideoConverting] = useState(false);
    // Upload progress (0–100) while the file goes up; null when idle.
    const [videoProgress, setVideoProgress] = useState<number | null>(null);
    const [videoMeta, setVideoMeta] = useState<{ seconds: number; w: number; h: number } | null>(null);
    const [dragOver, setDragOver] = useState<"images" | "video" | null>(null);
    const [skuManual, setSkuManual] = useState(false);
    const imageRef = useRef<HTMLInputElement>(null);
    const videoRef = useRef<HTMLInputElement>(null);

    // Phase 2 - per-product tax rate selection
    const [taxRateIds, setTaxRateIds] = useState<number[]>([]);

    // Fetch business settings to know if tax-inclusive pricing is on
    const { data: settingsData } = useQuery({
        queryKey: ["business-settings"],
        queryFn: () => settingsApi.get(),
        staleTime: 300_000,
    });
    const taxInclusive = settingsData?.settings?.tax_inclusive ?? false;

    const sensors = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    );

    // ── Data ──────────────────────────────────────────────────────────────────

    const { data: productData, isLoading } = useQuery({
        queryKey: ["product", id],
        queryFn: () => productsApi.get(Number(id)),
        enabled: isEditing,
    });
    const { data: catsData } = useQuery({
        queryKey: ["categories-flat"],
        queryFn: () => categoriesApi.list(),
    });
    const { data: currData } = useQuery({
        // The product form's own list, open to whoever may add or edit
        // products. It used to read Setup's (settings.view): a product
        // uploader then saw the Pricing tab with no price boxes in it.
        queryKey: ["product-price-currencies"],
        queryFn: () => productsApi.priceCurrencies(),
    });

    const product = productData?.product;
    const canSave = isEditing ? can("products.edit") && (product?.can_edit ?? true) : can("products.create");
    const canEditImagesAndVariants = can("products.edit") && (product?.can_edit ?? true);
    // Why the form is read-only for someone who edits products elsewhere.
    const lockedReason = isEditing && product && can("products.edit") && product.can_edit === false
        ? (!can("products.edit_any") && product.status === "draft"
            ? "You can change the products you added. This one was added by someone else."
            : !can("products.edit_any")
              ? "This product is not yours to change: it was added by someone else, or it is already published."
              : "This product is already published. Ask someone who may publish products to change it.")
        : null;
    const categories = useMemo(() => catsData?.data ?? [], [catsData]);
    const currencies: Currency[] = Object.values(
        (currData?.data ?? [])
            .filter((c) => c.is_active)
            .reduce(
                (acc, c) => ({ ...acc, [c.code]: c }),
                {} as Record<string, Currency>,
            ),
    );

    // ── Form ──────────────────────────────────────────────────────────────────

    // The owner's 5% rule on sale prices — the GLOBAL ceiling, never a role's
    // till limit (null for the super_admin).
    const discountCap = usePromotionCap();
    const capRef  = useRef(discountCap);
    capRef.current = discountCap;
    const formRef = useRef<any>(null);
    const form = useForm<FormValues>({
        resolver: withSalePriceCap(
            zodResolver(schema),
            () => capRef.current,
            () => formRef.current?.formState?.defaultValues?.prices as any,
        ),
        mode: "onSubmit",
        reValidateMode: "onChange",
        defaultValues: {
            sku: "",
            slug: "",
            category_id: null,
            product_type: "simple",
            status: "draft",
            is_featured: false,
            is_producible: false,
            brand: "",
            tax_class: "standard",
            low_stock_threshold: 5,
            weight: null,
            length: null,
            width: null,
            height: null,
            translations: [
                {
                    language_code: "en",
                    name: "",
                    description: "",
                    short_description: "",
                },
            ],
            prices: [],
            seo: [
                {
                    language_code: "en",
                    meta_title: "",
                    meta_description: "",
                    meta_keywords: "",
                    canonical_url: "",
                    og_title: "",
                    og_description: "",
                },
            ],
            measurements: [],
            features: [],
            catalog_metadata: null,
            aliases: [],
            production_stage_ids: [],
        },
    });
    formRef.current = form;
    const {
        register,
        handleSubmit,
        watch,
        setValue,
        getValues,
        reset,
        control,
        formState: { errors, dirtyFields },
    } = form;
    const transArr = useFieldArray({ control, name: "translations" });
    const priceArr = useFieldArray({ control, name: "prices" });
    const seoArr = useFieldArray({ control, name: "seo" });

    // ── Stable price auto-calculation handlers ────────────────────────────────
    // Defined here outside JSX so identity stays stable across renders,
    // preventing inputs from losing focus when other fields update.
    const baseCurrency = useMemo(
        () => currencies.find((c: any) => c.is_base || c.is_default),
        [currencies],
    );

    // targetIndex indexes the PRICES field array, not `currencies` — the two
    // are built in the same order today, but reading one with the other's index
    // is how this silently wrote into the wrong currency the day they differ.
    const handleRecalculate = useCallback(
        (targetIndex: number) => {
            const prices    = getValues("prices") ?? [];
            const baseIndex = prices.findIndex((p: any) => p.currency_code === baseCurrency?.code);
            if (baseIndex < 0) return;

            const baseRate = Number(baseCurrency?.exchange_rate ?? 1);
            const target   = currencies.find((c: any) => c.code === prices[targetIndex]?.currency_code);
            const rate     = configuredRate(target, baseCurrency);
            if (rate === null || !(baseRate > 0)) return;

            // The hub's figure (autoPrice): from the list this currency is
            // priced from (the rand from USD) when it has a price, else KES.
            const regular = Object.fromEntries(prices.map((p: any) => [p.currency_code, Number(p.regular_price ?? 0)]));
            const sale    = Object.fromEntries(prices.map((p: any) => [p.currency_code, Number(p.sale_price ?? 0)]));
            const code    = prices[targetIndex]?.currency_code;
            const reg     = autoPrice(code, regular, currencies);
            const sal     = autoPrice(code, sale, currencies);

            if (reg !== null) setValue(`prices.${targetIndex}.regular_price`, reg as any, { shouldDirty: true });
            if (sal !== null) setValue(`prices.${targetIndex}.sale_price`, sal as any, { shouldDirty: true });
        },
        [currencies, baseCurrency, getValues, setValue],
    );

    useEffect(() => {
        if (isEditing && product && currencies.length > 0) {
            const basePrices = product.prices
                .filter((p: any) => !p.product_variant_id)
                .reduce(
                    (acc: any, p: any) => ({ ...acc, [p.currency_code]: p }),
                    {},
                );
            reset({
                sku: product.sku,
                slug: product.slug,
                category_id: product.category_id,
                product_type: product.product_type,
                status: product.status,
                is_featured: product.is_featured,
                is_producible: product.is_producible,
                brand: product.brand ?? "",
                tax_class: product.tax_class ?? "standard",
                low_stock_threshold: product.low_stock_threshold,
                weight: product.weight ?? null,
                length: product.length ?? null,
                width: product.width ?? null,
                height: product.height ?? null,
                translations: product.translations.length
                    ? product.translations.map((t: any) => ({
                          language_code: t.language_code,
                          name: t.name,
                          description: t.description,
                          short_description: t.short_description ?? "",
                      }))
                    : [
                          {
                              language_code: "en",
                              name: "",
                              description: "",
                              short_description: "",
                          },
                      ],
                prices: currencies.map((c: any) => ({
                    currency_code: c.code,
                    regular_price: Number(
                        basePrices[c.code]?.regular_price ?? 0,
                    ),
                    sale_price: basePrices[c.code]?.sale_price
                        ? Number(basePrices[c.code].sale_price)
                        : null,
                    // Cost is the KES row's alone; an old figure on another
                    // row is neither shown nor sent back.
                    cost_price: c.code === COST_CURRENCY && basePrices[c.code]?.cost_price != null
                        ? Number(basePrices[c.code].cost_price)
                        : null,
                    sale_start_date:
                        basePrices[c.code]?.sale_start_date ?? null,
                    sale_end_date: basePrices[c.code]?.sale_end_date ?? null,
                })),
                seo: product.seo.length
                    ? product.seo.map((s: any) => ({
                          language_code: s.language_code,
                          meta_title: s.meta_title ?? "",
                          meta_description: s.meta_description ?? "",
                          meta_keywords: s.meta_keywords ?? "",
                          canonical_url: s.canonical_url ?? "",
                          og_title: s.og_title ?? "",
                          og_description: s.og_description ?? "",
                      }))
                    : [
                          {
                              language_code: "en",
                              meta_title: "",
                              meta_description: "",
                              meta_keywords: "",
                              canonical_url: "",
                              og_title: "",
                              og_description: "",
                          },
                      ],
                measurements: Array.isArray(product.measurements)
                    ? product.measurements
                    : [],
                features: product.features ?? [],
                catalog_metadata: catalogMetadataSchema.nullish().parse(product.catalog_metadata),
                aliases: product.aliases ?? [],
                production_stage_ids: product.production_stage_ids ?? [],
            });
            setImages(
                product.images
                    .slice()
                    .sort((a: any, b: any) => a.sort_order - b.sort_order),
            );
            setVideoUrl(product.video_url ?? null);
            // Opened while the queue is still working on it — pick the watch
            // back up rather than showing an empty box.
            setVideoConverting(product.video_status === "processing");
            // Phase 2 - restore tax rate selections from loaded product
            setTaxRateIds(product.tax_rate_ids ?? []);
            setSkuManual(true); // existing product SKU - treat as manual
        } else if (!isEditing && currencies.length > 0) {
            reset({
                sku: "",
                slug: "",
                category_id: null,
                product_type: "simple",
                status: "draft",
                is_featured: false,
                is_producible: false,
                brand: "",
                tax_class: "standard",
                low_stock_threshold: 5,
                weight: null,
                length: null,
                width: null,
                height: null,
                translations: [
                    {
                        language_code: "en",
                        name: "",
                        description: "",
                        short_description: "",
                    },
                ],
                prices: currencies.map((c: any) => ({
                    currency_code: c.code,
                    regular_price: 0,
                    sale_price: null,
                    cost_price: null,
                    sale_start_date: null,
                    sale_end_date: null,
                })),
                seo: [
                    {
                        language_code: "en",
                        meta_title: "",
                        meta_description: "",
                        meta_keywords: "",
                        canonical_url: "",
                        og_title: "",
                        og_description: "",
                    },
                ],
                measurements: [],
                features: [],
                catalog_metadata: null,
                aliases: [],
            production_stage_ids: [],
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [product, currencies.length, isEditing]);

    // ── Auto SKU ──────────────────────────────────────────────────────────────

    const watchedName = watch("translations.0.name") ?? "";
    const watchedCategoryId = watch("category_id");

    useEffect(() => {
        if (skuManual || isEditing) return;
        if (!watchedName) return;
        const category = categories.find((c) => c.id === watchedCategoryId);
        const catName = category?.name_en ?? "";
        const sku = generateSku(catName, watchedName);
        setValue("sku", sku, { shouldValidate: false });
    }, [
        watchedName,
        watchedCategoryId,
        categories,
        skuManual,
        isEditing,
        setValue,
    ]);

    // ── Save ──────────────────────────────────────────────────────────────────

    const saveMutation = useMutation({
        mutationFn: async (values: FormValues) => {
            const payload = {
                ...values,
                slug: values.slug || undefined,
                category_id: values.category_id ?? null,
                // Ensure NOT NULL columns always receive a value
                tax_class: values.tax_class?.trim() || "standard",
                brand: values.brand?.trim() || undefined,
                // getValues ensures we get the latest measurements even if setValue
                // didn't trigger a re-render cycle before handleSubmit fired
                measurements: getValues("measurements") ?? values.measurements ?? [],
                features: (getValues("features") ?? values.features ?? []).filter((f) => f.text?.trim()),
                aliases: values.aliases ? [...new Set(values.aliases.map((alias) => alias.trim()).filter(Boolean))] : undefined,
                catalog_metadata: values.catalog_metadata ? {
                    ...values.catalog_metadata,
                    family_aliases: [...new Set((values.catalog_metadata.family_aliases ?? []).map((alias) => alias.trim()).filter(Boolean))],
                } : values.catalog_metadata,
                production_stage_ids: getValues("production_stage_ids") ?? values.production_stage_ids ?? [],
            };
            const normalizedPayload = {
                ...payload,
                prices: withCostOnKesOnly(payload.prices ?? []),
                translations: payload.translations?.map((t) => ({
                    ...t,
                    short_description: t.short_description ?? "",
                })),
            };

            const changedFields = Object.keys(dirtyFields);
            const existingTaxRateIds = [...(product?.tax_rate_ids ?? [])].sort((a, b) => a - b);
            const selectedTaxRateIds = [...taxRateIds].sort((a, b) => a - b);
            const taxRatesUnchanged = JSON.stringify(existingTaxRateIds) === JSON.stringify(selectedTaxRateIds);
            if (isEditing && changedFields.length === 1 && changedFields[0] === "catalog_metadata" && taxRatesUnchanged) {
                // The product API supports a narrow metadata update. Do not
                // resubmit prices, stage templates, aliases, or tax pivots.
                return productsApi.update(Number(id), {
                    catalog_metadata: normalizedPayload.catalog_metadata,
                });
            }

            const updatePayload = {
                ...normalizedPayload,
                // Untouched price fields can contain display conversions
                // or defaults. Only an actual price edit may resubmit them.
                prices: dirtyFields.prices ? normalizedPayload.prices : undefined,
                production_stage_ids: dirtyFields.production_stage_ids ? normalizedPayload.production_stage_ids : undefined,
                aliases: dirtyFields.aliases ? normalizedPayload.aliases : undefined,
            };
            const res = isEditing
                ? await productsApi.update(Number(id), updatePayload)
                : await productsApi.create({ ...normalizedPayload, seo: normalizedPayload.seo ?? [] });

            // Phase 2 - sync tax rate assignments (separate pivot call)
            const productId = res.product.id;
            try {
                await productsApi.syncTaxRates(productId, taxRateIds);
            } catch (e) {
                // Non-fatal: log but don't fail the save
                console.warn("Tax rate sync failed:", e);
            }

            return res;
        },
        onSuccess: (res) => {
            // Phase 3C: a price or cost change past the maker's band waits for
            // approval — the live price stays, and the message says who signs.
            if (waitsForApproval(res)) toast.info(res.message);
            else toast.success(isEditing ? "Product saved." : "Product created.");
            qc.invalidateQueries({ queryKey: [PROPOSALS_QUERY_KEY] });
            qc.invalidateQueries({ queryKey: ["products"] });
            if (!isEditing)
                navigate(`/catalogue/products/${res.product.id}`, {
                    replace: true,
                });
            else qc.invalidateQueries({ queryKey: ["product", id] });
        },
        onError: (err: ApiError) => {
            if (err.errors?.sku)
                form.setError("sku", { message: err.errors.sku[0] });
            else toast.error(err.message);
        },
    });

    // ── Image handlers ────────────────────────────────────────────────────────

    const handleUpload = useCallback(
        async (files: FileList) => {
            if (!isEditing) {
                toast.error("Save the product first before uploading images.");
                return;
            }
            setUploading(true);
            try {
                // Optimise in the browser first: shrinks large photos to a fast,
                // high-quality WebP so the upload succeeds (and is quick) instead
                // of being rejected for size. Per-file fallback to the original.
                const { smartCompressImage } = await import("@/utils/compressImage");
                const optimized = await Promise.all(
                    Array.from(files).map((f) => smartCompressImage(f).catch(() => f)),
                );
                const res = await productsApi.uploadImages(Number(id), optimized);
                setImages((prev) => [...prev, ...res.images]);
                toast.success(`${res.images.length} image(s) uploaded.`);
            } catch (e: any) {
                toast.error(e.message ?? "Upload failed.");
            } finally {
                setUploading(false);
            }
        },
        [id, isEditing, toast],
    );

    // ── Video handlers ────────────────────────────────────────────────────────

    // The clip is sent as-is (no browser compression — that helper is for
    // photos); the Hub converts it to a small web MP4 on the server.
    const handleVideoUpload = useCallback(
        async (file: File) => {
            if (!isEditing) {
                toast.error("Save the product first before uploading a video.");
                return;
            }
            if (!/\.(mp4|mov|m4v|webm)$/i.test(file.name)) {
                toast.error("Upload an MP4, MOV, M4V or WebM clip.");
                return;
            }
            if (file.size > 100 * 1024 * 1024) {
                toast.error("Video must be under 100 MB. Trim it to a few seconds, or export at 1080p instead of 4K.");
                return;
            }
            // Say up front that a long clip is cut, rather than letting the
            // owner find out on the storefront.
            const seconds = await clipSeconds(file);
            if (seconds !== null && seconds > VIDEO_MAX_SECONDS + 0.5) {
                toast.info(
                    `This clip is ${Math.round(seconds)} seconds — only the first ${VIDEO_MAX_SECONDS} are kept. ` +
                    "Trim it first if the best shot comes later.",
                );
            }
            setVideoBusy(true);
            setVideoProgress(0);
            try {
                const res = await productsApi.uploadVideo(Number(id), file, setVideoProgress);
                toast.success(res.message);
                // The Hub answers 202 the moment the file is parked; ffmpeg
                // runs on the queue. Watch for it to finish rather than
                // leaving the owner looking at an empty box wondering whether
                // the upload took.
                if (res.video_status === "processing") {
                    setVideoConverting(true);
                } else {
                    setVideoUrl(res.video_url);
                }
            } catch (e: any) {
                toast.error(e.errors?.video?.[0] ?? e.message ?? "Upload failed.");
            } finally {
                setVideoBusy(false);
                setVideoProgress(null);
                if (videoRef.current) videoRef.current.value = "";
            }
        },
        [id, isEditing, toast],
    );

    // Poll while a conversion is running. Stops on the first settled answer,
    // on unmount, and after a ceiling — a spinner that never ends tells the
    // owner less than an honest "that did not work".
    useEffect(() => {
        if (!videoConverting || !id) return;

        let stop = false;
        let tries = 0;
        const tick = async () => {
            if (stop) return;
            tries += 1;
            try {
                const s = await productsApi.videoStatus(Number(id));
                if (stop) return;
                if (s.video_status === "processing") {
                    if (tries >= 60) {          // ~3 minutes
                        setVideoConverting(false);
                        toast.error("The video is still converting. Reopen this product shortly to check.");
                        return;
                    }
                    window.setTimeout(tick, 3000);
                    return;
                }
                setVideoConverting(false);
                if (s.video_status === "failed") {
                    toast.error("The clip could not be converted. Export it as an MP4 (H.264) and upload again.");
                } else {
                    setVideoUrl(s.video_url);
                    toast.success("Video converted for the web.");
                }
            } catch {
                if (stop) return;
                setVideoConverting(false);      // never strand the UI on a blip
            }
        };
        const t = window.setTimeout(tick, 2000);

        return () => { stop = true; window.clearTimeout(t); };
    }, [videoConverting, id, toast]);

    const handleVideoDelete = useCallback(async () => {
        if (!window.confirm("Remove this product's video?")) return;
        setVideoBusy(true);
        try {
            await productsApi.deleteVideo(Number(id));
            setVideoUrl(null);
            toast.success("Video removed.");
        } catch (e: any) {
            toast.error(e.message ?? "Could not remove the video.");
        } finally {
            setVideoBusy(false);
        }
    }, [id, toast]);

    const handleSetPrimary = useCallback(
        async (imageId: number) => {
            await productsApi.setPrimaryImage(Number(id), imageId);
            setImages((prev) =>
                prev.map((img) => ({ ...img, is_primary: img.id === imageId })),
            );
        },
        [id],
    );

    const handleDeleteImage = useCallback(
        async (imageId: number) => {
            await productsApi.deleteImage(Number(id), imageId);
            setImages((prev) => {
                const f = prev.filter((img) => img.id !== imageId);
                if (f.length > 0 && !f.some((i) => i.is_primary))
                    f[0].is_primary = true;
                return f;
            });
            toast.success("Image deleted.");
        },
        [id, toast],
    );

    const handleImageDragEnd = useCallback(
        async (event: DragEndEvent) => {
            const { active, over } = event;
            if (!over || active.id === over.id) return;
            const reordered = arrayMove(
                images,
                images.findIndex((i) => i.id === active.id),
                images.findIndex((i) => i.id === over.id),
            ).map((img, idx) => ({ ...img, sort_order: idx + 1 }));
            setImages(reordered);
            await productsApi.reorderImages(
                Number(id),
                reordered.map((img) => ({
                    id: img.id,
                    sort_order: img.sort_order,
                })),
            );
        },
        [images, id],
    );

    const deleteVariantMutation = useMutation({
        mutationFn: (variantId: number) =>
            productsApi.deleteVariant(Number(id), variantId),
        onSuccess: () => {
            qc.invalidateQueries({ queryKey: ["product", id] });
            toast.success("Variant deleted.");
            setDeletingVariant(null);
        },
        onError: (err: ApiError) => toast.error(err.message),
    });

    // ── Derived ───────────────────────────────────────────────────────────────

    const enIdx = transArr.fields.findIndex((f) => f.language_code === "en");
    const enName = watch(`translations.${enIdx >= 0 ? enIdx : 0}.name`) ?? "";

    if (isEditing && isLoading)
        return (
            <div className="flex items-center justify-center h-64">
                <Spinner size="lg" />
            </div>
        );

    return (
        <div className="animate-fade-in">
            {/* Header */}
            <div className="flex flex-col gap-3 mb-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-3 min-w-0">
                    <button
                        onClick={() => {
                            if (!measurementDirty || window.confirm("You have unsaved measurement changes. Leave without saving?")) navigate("/catalogue/products");
                        }}
                        className="text-surface-400 hover:text-surface-600 transition-colors shrink-0"
                    >
                        <svg
                            className="w-5 h-5"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={2}
                        >
                            <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="M10 19l-7-7m0 0l7-7m-7 7h18"
                            />
                        </svg>
                    </button>
                    <div className="min-w-0">
                        <h1 className="text-lg font-bold text-surface-900 leading-tight truncate">
                            {isEditing
                                ? enName || product?.sku || "Edit Product"
                                : "New Product"}
                        </h1>
                        {isEditing && (
                            <p className="text-xs text-surface-400 font-mono truncate">
                                {product?.sku}
                            </p>
                        )}
                    </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    <select
                        className="input text-sm py-1.5 w-28 sm:w-32"
                        disabled={!canPublish}
                        title={canPublish ? undefined : "You save drafts. Someone who may publish products puts them on sale."}
                        value={watch("status")}
                        onChange={(e) =>
                            setValue("status", e.target.value as FormValues["status"], { shouldDirty: true })
                        }
                    >
                        <option value="draft">Draft</option>
                        {(canPublish || watch("status") === "active") && <option value="active">Active</option>}
                        {(canPublish || watch("status") === "inactive") && <option value="inactive">Inactive</option>}
                        {(canPublish || watch("status") === "archived") && <option value="archived">Archived</option>}
                    </select>
                    {canSave && (
                    <button
                        onClick={handleSubmit(
                            (v) => saveMutation.mutate(v),
                            (errs) => {
                                // Determine which tabs contain errors and navigate to the first one
                                const hasContent =
                                    !!errs.translations || !!errs.sku;
                                const hasPricing = !!errs.prices;
                                const hasMeasurements = !!errs.measurements;

                                if (hasContent) {
                                    setActiveTab("content");
                                } else if (hasPricing) {
                                    setActiveTab("pricing");
                                } else if (hasMeasurements) {
                                    setActiveTab("measurements");
                                }

                                // Build a human-readable summary of what's missing
                                const missing: string[] = [];
                                if (errs.translations?.[0]?.name)
                                    missing.push("Product Name");
                                if (errs.translations?.[0]?.description)
                                    missing.push("Full Description");
                                if (errs.sku) missing.push("SKU");
                                if (errs.prices)
                                    missing.push("Pricing (check Regular Price)");
                                if (errs.measurements)
                                    missing.push("Measurements");

                                const msg =
                                    missing.length > 0
                                        ? `Please fill in: ${missing.join(", ")}.`
                                        : "Please fix the highlighted errors before saving.";
                                toast.error(msg);
                            },
                        )}
                        disabled={saveMutation.isPending}
                        className="btn-primary btn-sm"
                    >
                        {saveMutation.isPending && (
                            <Spinner
                                size="xs"
                                className="border-white/30 border-t-white"
                            />
                        )}
                        {isEditing ? "Save" : "Create"}
                    </button>
                    )}
                </div>
            </div>

            {lockedReason && (
                <p className="rounded-xl border border-warning/30 bg-warning-light/40 px-4 py-3 text-sm text-surface-800">
                    {lockedReason}
                </p>
            )}
            {!lockedReason && !canPublish && canSave && (
                <p className="rounded-xl border border-surface-200 bg-surface-50 px-4 py-3 text-sm text-surface-700">
                    What you save here is a draft. Someone who may publish products puts it on sale.
                </p>
            )}
            {/* Two-column layout: stacked on mobile, side-by-side on xl */}
            <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
                {/* ── LEFT: Main content ─────────────────────────────────────────── */}
                <div className="flex-1 min-w-0 space-y-3">
                    <div className="flex gap-0 border-b border-line overflow-x-auto no-scrollbar">
                        {[...BASE_TABS, ...(watch("is_producible") ? PRODUCTION_TABS : [])].map((tab) => {
                            // Determine if this tab has any validation errors
                            const tabHasError =
                                (tab.id === "content" && (!!errors.translations || !!errors.sku)) ||
                                (tab.id === "pricing" && !!errors.prices) ||
                                (tab.id === "measurements" && !!errors.measurements);
                            return (
                            <button
                                key={tab.id}
                                onClick={() => setActiveTab(tab.id)}
                                className={clsx(
                                    "relative px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap shrink-0",
                                    activeTab === tab.id
                                        ? "border-brand-500 text-brand-600"
                                        : "border-transparent text-surface-500 hover:text-surface-700",
                                )}
                            >
                                {tab.label}
                                {tabHasError && (
                                    <span className="absolute top-1.5 right-0.5 w-1.5 h-1.5 rounded-full bg-danger" />
                                )}
                            </button>
                        );})}
                    </div>

                    {/* ── CONTENT TAB ─────────────────────────────────────────────── */}
                    {activeTab === "content" && (
                        <div className="space-y-3">
                            {/* Organisation fields - moved from sidebar */}
                            <div className="card">
                                <div className="card-body">
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                        <Field label="Category">
                                            <FieldSelect
                                                className="input text-sm"
                                                value={
                                                    watch("category_id") ?? ""
                                                }
                                                onChange={(e) =>
                                                    setValue(
                                                        "category_id",
                                                        e.target.value
                                                            ? Number(
                                                                  e.target
                                                                      .value,
                                                              )
                                                            : null,
                                                        { shouldDirty: true },
                                                    )
                                                }
                                            >
                                                <option value="">
                                                    - None -
                                                </option>
                                                {categories.map((c) => (
                                                    <option
                                                        key={c.id}
                                                        value={c.id}
                                                    >
                                                        {c.breadcrumb ||
                                                            c.name_en}
                                                    </option>
                                                ))}
                                            </FieldSelect>
                                        </Field>
                                        <Field label="Type">
                                            <FieldSelect
                                                className="input text-sm"
                                                {...register("product_type")}
                                            >
                                                <option value="simple">
                                                    Simple
                                                </option>
                                                <option value="variable">
                                                    Variable
                                                </option>
                                                <option value="made_to_order">
                                                    Made to Order
                                                </option>
                                            </FieldSelect>
                                        </Field>
                                        <Field label="Brand">
                                            <FieldInput
                                                className="input text-sm"
                                                {...register("brand")}
                                                placeholder="Bethany House"
                                            />
                                        </Field>
                                        <Field label="Tax Class">
                                            <FieldInput
                                                className="input text-sm"
                                                {...register("tax_class")}
                                                placeholder="standard"
                                            />
                                        </Field>
                                    </div>
                                </div>
                            </div>

                            {/* English content */}
                            {transArr.fields.map((field, i) => {
                                if (field.language_code !== "en") return null;
                                return (
                                    <div key={field.id} className="card">
                                        <div className="card-body space-y-3">
                                            <Field
                                                label="Product Name"
                                                error={
                                                    errors.translations?.[i]
                                                        ?.name?.message
                                                }
                                                required
                                            >
                                                <FieldInput
                                                    className={`input ${errors.translations?.[i]?.name ? "input-error" : ""}`}
                                                    {...register(
                                                        `translations.${i}.name`,
                                                    )}
                                                    placeholder="e.g. Classic Ankara Wrap Dress"
                                                    autoFocus
                                                />
                                            </Field>
                                            <Field
                                                label="Short Description"
                                                hint="One-liner shown in product cards"
                                            >
                                                <FieldInput
                                                    className="input"
                                                    {...register(
                                                        `translations.${i}.short_description`,
                                                    )}
                                                    placeholder="Brief summary"
                                                />
                                            </Field>
                                            <Field
                                                label="Full Description"
                                                error={
                                                    errors.translations?.[i]
                                                        ?.description?.message
                                                }
                                                required
                                            >
                                                <Controller
                                                    control={control}
                                                    name={`translations.${i}.description`}
                                                    render={({ field }) => (
                                                        <RichEditor
                                                            value={
                                                                field.value ??
                                                                ""
                                                            }
                                                            onChange={
                                                                field.onChange
                                                            }
                                                            placeholder="Full product description, materials, care instructions, sizing guide…"
                                                            error={
                                                                !!errors
                                                                    .translations?.[
                                                                    i
                                                                ]?.description
                                                            }
                                                            minHeight={160}
                                                        />
                                                    )}
                                                />
                                                {errors.translations?.[i]
                                                    ?.description && (
                                                    <p className="text-xs text-danger mt-1">
                                                        {
                                                            errors.translations[
                                                                i
                                                            ].description
                                                                ?.message
                                                        }
                                                    </p>
                                                )}
                                            </Field>
                                        </div>
                                    </div>
                                );
                            })}

                            {/* Other translations */}
                            {transArr.fields
                                .filter((f) => f.language_code !== "en")
                                .map((field) => {
                                    const i = transArr.fields.findIndex(
                                        (f) => f.id === field.id,
                                    );
                                    const labels: Record<string, string> = {
                                        sw: "🇰🇪 Swahili",
                                        fr: "🇫🇷 French",
                                        pt: "🇵🇹 Portuguese",
                                    };
                                    return (
                                        <details
                                            key={field.id}
                                            className="card group"
                                        >
                                            <summary className="card-body py-3 cursor-pointer list-none flex items-center justify-between text-sm font-medium text-surface-600">
                                                {labels[field.language_code] ??
                                                    field.language_code}
                                                <svg
                                                    className="w-4 h-4 text-surface-400 group-open:rotate-180 transition-transform"
                                                    fill="none"
                                                    viewBox="0 0 24 24"
                                                    stroke="currentColor"
                                                    strokeWidth={2}
                                                >
                                                    <path
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                        d="M19 9l-7 7-7-7"
                                                    />
                                                </svg>
                                            </summary>
                                            <div className="px-4 pb-4 space-y-3 border-t border-line pt-3">
                                                <Field label="Name">
                                                    <FieldInput
                                                        className="input"
                                                        {...register(
                                                            `translations.${i}.name`,
                                                        )}
                                                    />
                                                </Field>
                                                <Field label="Short Desc">
                                                    <FieldInput
                                                        className="input"
                                                        {...register(
                                                            `translations.${i}.short_description`,
                                                        )}
                                                    />
                                                </Field>
                                                <Field label="Description">
                                                    <Controller
                                                        control={control}
                                                        name={`translations.${i}.description`}
                                                        render={({ field }) => (
                                                            <RichEditor
                                                                value={
                                                                    field.value ??
                                                                    ""
                                                                }
                                                                onChange={
                                                                    field.onChange
                                                                }
                                                                minHeight={100}
                                                            />
                                                        )}
                                                    />
                                                </Field>
                                            </div>
                                        </details>
                                    );
                                })}

                            <div className="flex gap-2">
                                {[
                                    { code: "sw", label: "Swahili" },
                                    { code: "fr", label: "French" },
                                    { code: "pt", label: "Portuguese" },
                                ]
                                    .filter(
                                        (l) =>
                                            !transArr.fields.some(
                                                (f) =>
                                                    f.language_code === l.code,
                                            ),
                                    )
                                    .map((l) => (
                                        <button
                                            key={l.code}
                                            type="button"
                                            onClick={() =>
                                                transArr.append({
                                                    language_code: l.code,
                                                    name: "",
                                                    description: "",
                                                    short_description: "",
                                                })
                                            }
                                            className="btn-ghost btn-sm text-xs"
                                        >
                                            + {l.label}
                                        </button>
                                    ))}
                            </div>
                        </div>
                    )}

                    {/* ── MEDIA TAB ───────────────────────────────────────────────── */}
                    {activeTab === "media" && (
                        <div className="card">
                            <div className="card-header flex items-center justify-between">
                                <div>
                                    <h3 className="text-sm font-semibold text-surface-900">
                                        Product Images
                                    </h3>
                                    <p className="text-xs text-surface-400 mt-0.5">
                                        Drag to reorder · Hover to set primary
                                        or delete
                                    </p>
                                </div>
                                {canEditImagesAndVariants && (
                                <button
                                    onClick={() => imageRef.current?.click()}
                                    disabled={!isEditing || uploading}
                                    className="btn-primary btn-sm"
                                >
                                    {uploading ? (
                                        <Spinner
                                            size="xs"
                                            className="border-white/30 border-t-white"
                                        />
                                    ) : null}
                                    Upload
                                </button>
                                )}
                                <input
                                    ref={imageRef}
                                    type="file"
                                    accept="image/*"
                                    multiple
                                    className="hidden"
                                    onChange={(e) =>
                                        e.target.files &&
                                        handleUpload(e.target.files)
                                    }
                                />
                            </div>
                            <div
                                className="card-body"
                                onDragOver={(e) => {
                                    if (!isEditing || !canEditImagesAndVariants || !e.dataTransfer.types.includes("Files")) return;
                                    e.preventDefault();
                                    setDragOver("images");
                                }}
                                onDragLeave={() => setDragOver(null)}
                                onDrop={(e) => {
                                    if (!isEditing || !canEditImagesAndVariants || !e.dataTransfer.files.length) return;
                                    e.preventDefault();
                                    setDragOver(null);
                                    handleUpload(e.dataTransfer.files);
                                }}
                            >
                                {!isEditing && (
                                    <p className="text-xs text-amber-600 bg-amber-50 px-3 py-2 rounded-lg mb-3">
                                        Save the product first, then upload
                                        images.
                                    </p>
                                )}
                                {isEditing && images.length === 0 && videoUrl && (
                                    // A clip with no photo: the storefront cards
                                    // need a still to play over, and the website
                                    // fills the gap with its own built-in photos
                                    // (or a placeholder) — none of which live
                                    // here, so the Hub shows nothing for them.
                                    <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 px-3 py-2.5 rounded-lg mb-3">
                                        <p className="font-semibold">This product has a video but no photos in the Hub.</p>
                                        <p className="mt-0.5">
                                            Until you upload photos here, the website shows its own built-in photos for it
                                            (or a placeholder). Photos you upload replace those everywhere, and the video
                                            plays over the first one.
                                        </p>
                                    </div>
                                )}
                                {images.length === 0 ? (
                                    <div
                                        onClick={() =>
                                            isEditing &&
                                            canEditImagesAndVariants &&
                                            imageRef.current?.click()
                                        }
                                        className={`border-2 border-dashed rounded-xl p-10 text-center cursor-pointer hover:border-brand-300 hover:bg-brand-50 transition-colors ${dragOver === "images" ? "border-brand-400 bg-brand-50" : "border-surface-200"}`}
                                    >
                                        <svg
                                            className="w-8 h-8 text-surface-500 mx-auto mb-2"
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke="currentColor"
                                            strokeWidth={1.5}
                                        >
                                            <path
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                                d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
                                            />
                                        </svg>
                                        <p className="text-sm text-surface-400">
                                            Click or drop photos here
                                        </p>
                                        <p className="text-xs text-surface-500 mt-1">
                                            PNG, JPG, WebP · optimised automatically for fast, high-quality upload
                                        </p>
                                    </div>
                                ) : (
                                    <DndContext
                                        sensors={sensors}
                                        collisionDetection={closestCenter}
                                        onDragEnd={handleImageDragEnd}
                                    >
                                        <SortableContext
                                            items={images.map((i) => i.id)}
                                            strategy={
                                                horizontalListSortingStrategy
                                            }
                                        >
                                            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
                                                {images.map((img, idx) => (
                                                    <SortableImage
                                                        key={img.id}
                                                        image={img}
                                                        onSetPrimary={
                                                            handleSetPrimary
                                                        }
                                                        onDelete={
                                                            handleDeleteImage
                                                        }
                                                        onZoom={() => setZoomedIndex(idx)}
                                                    />
                                                ))}
                                                {canEditImagesAndVariants && (
                                                <div
                                                    onClick={() =>
                                                        imageRef.current?.click()
                                                    }
                                                    className="aspect-square border-2 border-dashed border-surface-200 rounded-xl flex flex-col items-center justify-center cursor-pointer hover:border-brand-300 hover:bg-brand-50 transition-colors"
                                                >
                                                    <svg
                                                        className="w-5 h-5 text-surface-500"
                                                        fill="none"
                                                        viewBox="0 0 24 24"
                                                        stroke="currentColor"
                                                        strokeWidth={2}
                                                    >
                                                        <path
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                            d="M12 4.5v15m7.5-7.5h-15"
                                                        />
                                                    </svg>
                                                    <p className="text-2xs text-surface-400 mt-1">
                                                        Add
                                                    </p>
                                                </div>
                                                )}
                                            </div>
                                        </SortableContext>
                                    </DndContext>
                                )}
                            </div>
                        </div>
                    )}

                    {activeTab === "media" && (
                        <div className="card mt-4">
                            <div className="card-header flex items-center justify-between">
                                <div>
                                    <h3 className="text-sm font-semibold text-surface-900">
                                        Product Video
                                    </h3>
                                    <p className="text-xs text-surface-400 mt-0.5">
                                        A short silent clip that plays over the photo when a shopper hovers the product (or scrolls to it on a phone)
                                    </p>
                                </div>
                                {canEditImagesAndVariants && (
                                    <div className="flex items-center gap-2">
                                        {videoUrl && (
                                            <button
                                                type="button"
                                                onClick={handleVideoDelete}
                                                disabled={videoBusy}
                                                className="btn-secondary btn-sm"
                                            >
                                                Remove
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            onClick={() => videoRef.current?.click()}
                                            disabled={!isEditing || videoBusy || videoConverting}
                                            className="btn-primary btn-sm"
                                        >
                                            {videoBusy ? (
                                                <Spinner
                                                    size="xs"
                                                    className="border-white/30 border-t-white"
                                                />
                                            ) : null}
                                            {videoUrl ? "Replace" : "Upload"}
                                        </button>
                                    </div>
                                )}
                                <input
                                    ref={videoRef}
                                    type="file"
                                    accept="video/mp4,video/quicktime,video/x-m4v,video/webm,.mp4,.mov,.m4v,.webm"
                                    className="hidden"
                                    onChange={(e) =>
                                        e.target.files?.[0] &&
                                        handleVideoUpload(e.target.files[0])
                                    }
                                />
                            </div>
                            <div
                                className="card-body"
                                onDragOver={(e) => {
                                    if (!isEditing || !canEditImagesAndVariants || videoBusy || videoConverting || !e.dataTransfer.types.includes("Files")) return;
                                    e.preventDefault();
                                    setDragOver("video");
                                }}
                                onDragLeave={() => setDragOver(null)}
                                onDrop={(e) => {
                                    const f = e.dataTransfer.files?.[0];
                                    if (!f || !isEditing || !canEditImagesAndVariants || videoBusy || videoConverting) return;
                                    e.preventDefault();
                                    setDragOver(null);
                                    handleVideoUpload(f);
                                }}
                            >
                                {videoProgress !== null ? (
                                    // The file is still going up. A bar with a
                                    // number says "keep this tab open"; a bare
                                    // spinner for a minute said "stuck".
                                    <div className="border border-surface-200 rounded-xl p-5" role="status" aria-live="polite">
                                        <div className="flex items-center justify-between text-sm">
                                            <p className="font-medium text-surface-900">
                                                {videoProgress < 100 ? "Uploading…" : "Upload complete — handing over for conversion…"}
                                            </p>
                                            <span className="tabular-nums text-surface-500">{videoProgress}%</span>
                                        </div>
                                        <div className="mt-2 h-2 rounded-full bg-surface-100 overflow-hidden">
                                            <div
                                                className="h-full bg-brand-500 transition-[width] duration-300"
                                                style={{ width: `${videoProgress}%` }}
                                            />
                                        </div>
                                        <p className="text-xs text-surface-500 mt-2">Keep this page open until the upload finishes.</p>
                                    </div>
                                ) : videoConverting ? (
                                    // The upload is done; ffmpeg is running on the
                                    // queue. Saying so is the difference between
                                    // "wait a moment" and "that didn't work" —
                                    // which is what an empty box used to imply.
                                    <div className="flex items-center gap-3 border border-surface-200 rounded-xl p-6">
                                        <Spinner size="sm" />
                                        <div className="text-sm">
                                            <p className="font-medium text-surface-900">
                                                Converting for the web…
                                            </p>
                                            <p className="text-xs text-surface-500">
                                                This takes a few seconds. You can keep working — it will
                                                appear here when it is ready.
                                            </p>
                                        </div>
                                    </div>
                                ) : videoUrl ? (
                                    <div className="flex flex-col sm:flex-row gap-5 items-start">
                                        {/* Sized like a product tile, so it reads as
                                            the clip a shopper sees on the card. */}
                                        <video
                                            key={videoUrl}
                                            src={videoUrl}
                                            controls
                                            muted
                                            loop
                                            autoPlay
                                            playsInline
                                            preload="metadata"
                                            onLoadedMetadata={(e) => {
                                                const v = e.currentTarget;
                                                setVideoMeta({ seconds: v.duration, w: v.videoWidth, h: v.videoHeight });
                                            }}
                                            className="w-40 sm:w-44 aspect-[4/5] object-cover rounded-xl bg-surface-900 shrink-0"
                                        />
                                        <div className="text-sm space-y-3 min-w-0 flex-1">
                                            <div className="flex flex-wrap gap-1.5">
                                                <span className="inline-flex items-center gap-1 text-2xs font-semibold text-emerald-700 bg-emerald-50 rounded-full px-2 py-0.5">
                                                    ● Ready — shown wherever the product is published
                                                </span>
                                                {videoMeta && Number.isFinite(videoMeta.seconds) && (
                                                    <span className="text-2xs text-surface-600 bg-surface-100 rounded-full px-2 py-0.5 tabular-nums">
                                                        {videoMeta.seconds.toFixed(1)} s
                                                    </span>
                                                )}
                                                {videoMeta && videoMeta.w > 0 && (
                                                    <span className="text-2xs text-surface-600 bg-surface-100 rounded-full px-2 py-0.5 tabular-nums">
                                                        {videoMeta.w}×{videoMeta.h}
                                                    </span>
                                                )}
                                                <span className="text-2xs text-surface-600 bg-surface-100 rounded-full px-2 py-0.5">
                                                    Silent loop
                                                </span>
                                            </div>
                                            <ul className="text-xs text-surface-500 space-y-1 list-disc pl-4">
                                                <li>Plays first in the product page gallery.</li>
                                                <li>Plays over the main photo when a shopper hovers the product card (or scrolls to it on a phone).</li>
                                            </ul>
                                            <a
                                                href={videoUrl}
                                                target="_blank"
                                                rel="noreferrer"
                                                className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
                                            >
                                                Open the clip in a new tab ↗
                                            </a>
                                        </div>
                                    </div>
                                ) : (
                                    <div
                                        onClick={() =>
                                            isEditing &&
                                            canEditImagesAndVariants &&
                                            !videoBusy &&
                                            !videoConverting &&
                                            videoRef.current?.click()
                                        }
                                        className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer hover:border-brand-300 hover:bg-brand-50 transition-colors ${dragOver === "video" ? "border-brand-400 bg-brand-50" : "border-surface-200"}`}
                                    >
                                        <svg
                                            className="w-8 h-8 text-surface-500 mx-auto mb-2"
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke="currentColor"
                                            strokeWidth={1.5}
                                        >
                                            <path
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                                d="M15.75 10.5l4.72-4.72a.75.75 0 011.28.53v11.38a.75.75 0 01-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 002.25-2.25v-9a2.25 2.25 0 00-2.25-2.25h-9A2.25 2.25 0 002.25 7.5v9a2.25 2.25 0 002.25 2.25z"
                                            />
                                        </svg>
                                        <p className="text-sm text-surface-400">
                                            {isEditing ? "Click or drop a video here" : "Save the product first, then upload a video"}
                                        </p>
                                        <p className="text-xs text-surface-500 mt-1">
                                            MP4, MOV or WebM · under 100 MB · the first {VIDEO_MAX_SECONDS} seconds are kept, so lead with the shot that sells it · converted to sharp 1080p automatically
                                        </p>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {/* ── PRICING TAB ─────────────────────────────────────────────── */}
                    {activeTab === "pricing" && (
                        <div className="card">
                            <div className="card-header">
                                <h3 className="text-sm font-semibold text-surface-900">
                                    Pricing
                                </h3>
                                <p className="text-xs text-surface-400 mt-0.5">
                                    Set tax rates first, then configure prices per currency.
                                </p>
                            </div>
                            <div className="card-body space-y-4">

                                {/* ── Tax Rates (moved to top) ─────────────────── */}
                                <div className="rounded-xl border border-line bg-surface-50/50 p-4 space-y-3">
                                    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                                        <div>
                                            <h4 className="text-sm font-semibold text-surface-800">
                                                Applicable Tax Rates
                                            </h4>
                                            <p className="text-xs text-surface-400 mt-0.5">
                                                Select which taxes apply to this product.
                                                Leave empty to use the global default rate.
                                            </p>
                                        </div>
                                        <a
                                            href="/settings/taxes"
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-xs text-brand-500 hover:underline shrink-0"
                                        >
                                            Manage rates ↗
                                        </a>
                                    </div>
                                    <TaxRateSelector
                                        selectedIds={taxRateIds}
                                        onChange={setTaxRateIds}
                                        taxInclusive={taxInclusive}
                                    />
                                </div>

                                {/* ── Changes waiting for approval (Phase 3C) ───── */}
                                {product && (
                                    <PendingChanges
                                        subjectType="product_price"
                                        subjectIds={[
                                            ...(product.prices ?? []).map((p) => Number(p.id)),
                                            ...(product.variants ?? []).flatMap((v) => (v.prices ?? []).map((p) => Number(p.id))),
                                        ]}
                                    />
                                )}
                                {isEditing && (
                                    <p className="text-2xs text-surface-500">
                                        A price change of more than 10%, or one that sells below cost, needs
                                        approval from finance (and the super admin when more than 20% below
                                        cost). A cost change of more than 5% needs finance (and the super admin
                                        above 25%). Until then the current figure stays.
                                    </p>
                                )}
                                {product && can("products.edit_cost") && !can("products.edit") && (
                                    <CostProposalPanel product={product} />
                                )}

                                {/* Auto-calculates non-base currency prices — renders nothing visible */}
                                {/* ── Currency prices ──────────────────────────── */}
                                <div className="space-y-3">
                                    <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider">
                                        Base Prices
                                    </p>
                                    <p className="text-xs text-surface-400 -mt-2">
                                        Set the default currency price — other currencies are auto-calculated from exchange rates. You can override any price manually.
                                    </p>
                                    {/* Warning when base-currency regular price is 0 */}
                                    {(() => {
                                        const baseIdx = priceArr.fields.findIndex(
                                            (f) => f.currency_code === baseCurrency?.code,
                                        );
                                        const basePrice = baseIdx >= 0
                                            ? Number(watch(`prices.${baseIdx}.regular_price`) ?? 0)
                                            : 0;
                                        return basePrice === 0 && baseCurrency ? (
                                            <div className="flex items-start gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2.5 text-xs text-amber-800">
                                                <svg className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                                                </svg>
                                                <span>
                                                    The <strong>{baseCurrency.code}</strong> regular price is <strong>0</strong>. Set a price before publishing.
                                                </span>
                                            </div>
                                        ) : null;
                                    })()}
                                <PriceRows
                                    fields={priceArr.fields}
                                    currencies={currencies}
                                    baseCurrency={baseCurrency}
                                    control={control}
                                    setValue={setValue}
                                    onRecalculate={handleRecalculate}
                                />
                                </div>
                            </div>
                        </div>
                    )}

                    {/* ── VARIANTS TAB ────────────────────────────────────────────── */}
                    {activeTab === "variants" && (
                        <div className="card">
                            <div className="card-header flex items-center justify-between">
                                <div>
                                    <h3 className="text-sm font-semibold text-surface-900">
                                        Product Variants
                                    </h3>
                                    <p className="text-xs text-surface-400 mt-0.5">
                                        Define attributes (Size, Colour…) and
                                        generate all combinations automatically.
                                    </p>
                                </div>
                                {watch("product_type") === "variable" &&
                                    isEditing && (
                                        <button
                                            onClick={() =>
                                                setVariantGenerator(true)
                                            }
                                            className="btn-primary btn-sm"
                                        >
                                            + Generate from Attributes
                                        </button>
                                    )}
                            </div>
                            <div className="card-body">
                                {watch("product_type") !== "variable" ? (
                                    <div className="text-center py-6">
                                        <p className="text-sm text-surface-500 mb-2">
                                            Product type is{" "}
                                            <strong>
                                                {watch("product_type")?.replace(
                                                    "_",
                                                    " ",
                                                )}
                                            </strong>
                                            .
                                        </p>
                                        <button
                                            onClick={() =>
                                                setValue(
                                                    "product_type",
                                                    "variable",
                                                    { shouldDirty: true },
                                                )
                                            }
                                            className="btn-secondary btn-sm text-xs"
                                        >
                                            Switch to Variable
                                        </button>
                                    </div>
                                ) : !isEditing ? (
                                    <p className="text-sm text-surface-400 text-center py-6">
                                        Save the product first, then generate
                                        variants.
                                    </p>
                                ) : (product?.variants?.length ?? 0) === 0 ? (
                                    <div className="text-center py-8">
                                        <p className="text-sm text-surface-400 mb-1">
                                            No variants yet.
                                        </p>
                                        <p className="text-xs text-surface-500 mb-3">
                                            Click "Generate from Attributes" to
                                            define sizes, colours, and other
                                            options.
                                        </p>
                                        <button
                                            onClick={() =>
                                                setVariantGenerator(true)
                                            }
                                            className="btn-primary btn-sm"
                                        >
                                            Generate from Attributes
                                        </button>
                                    </div>
                                ) : (
                                    <>
                                        <div className="overflow-x-auto -mx-4 sm:mx-0">
                                        <table className="w-full text-sm min-w-[500px]">
                                            <thead>
                                                <tr className="border-b border-line text-xs text-surface-500 uppercase">
                                                    <th className="pb-2 text-left font-semibold">
                                                        Variant
                                                    </th>
                                                    <th className="pb-2 text-left font-semibold">
                                                        SKU
                                                    </th>
                                                    <th className="pb-2 text-left font-semibold">
                                                        Attributes
                                                    </th>
                                                    {currencies
                                                        .slice(0, 2)
                                                        .map((c: any) => (
                                                            <th
                                                                key={c.code}
                                                                className="pb-2 text-right font-semibold"
                                                            >
                                                                {c.code}
                                                            </th>
                                                        ))}
                                                    <th className="pb-2 text-center font-semibold">
                                                        Status
                                                    </th>
                                                    <th className="pb-2" />
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-line">
                                                {product?.variants?.map((v) => (
                                                    <tr
                                                        key={v.id}
                                                        className="hover:bg-surface-50 transition-colors"
                                                    >
                                                        <td className="py-2.5">
                                                            <div className="flex items-center gap-1.5">
                                                                <span className="font-medium text-surface-800">
                                                                    {
                                                                        v.variant_name
                                                                    }
                                                                </span>
                                                                {v.is_default && (
                                                                    <span className="badge badge-info text-2xs">
                                                                        Default
                                                                    </span>
                                                                )}
                                                            </div>
                                                            {canEditImagesAndVariants && (
                                                                <button type="button" onClick={() => setEditingVariant(v)}
                                                                    className="mt-1 text-xs font-medium text-brand-600 underline underline-offset-2 sm:hidden"
                                                                    aria-label={`Edit ${v.variant_name} and price`}>
                                                                    Edit price
                                                                </button>
                                                            )}
                                                        </td>
                                                        <td className="py-2.5">
                                                            <span className="text-xs font-mono bg-surface-100 text-surface-500 px-1.5 py-0.5 rounded">
                                                                {v.sku}
                                                            </span>
                                                        </td>
                                                        <td className="py-2.5">
                                                            <div className="flex gap-1 flex-wrap">
                                                                {Object.entries(
                                                                    v.attributes ??
                                                                        {},
                                                                ).map(
                                                                    ([
                                                                        k,
                                                                        val,
                                                                    ]) => (
                                                                        <span
                                                                            key={
                                                                                k
                                                                            }
                                                                            className="text-xs bg-surface-100 text-surface-600 px-1.5 py-0.5 rounded"
                                                                        >
                                                                            {String(
                                                                                val,
                                                                            )}
                                                                        </span>
                                                                    ),
                                                                )}
                                                            </div>
                                                        </td>
                                                        {currencies
                                                            .slice(0, 2)
                                                            .map((c: any) => {
                                                                const p =
                                                                    v.prices?.find(
                                                                        (x) =>
                                                                            x.currency_code ===
                                                                            c.code,
                                                                    );
                                                                return (
                                                                    <td
                                                                        key={
                                                                            c.code
                                                                        }
                                                                        className="py-2.5 text-right"
                                                                    >
                                                                        {p ? (
                                                                            <span className="text-sm font-medium">
                                                                                {Number(
                                                                                    p.regular_price,
                                                                                ).toLocaleString()}
                                                                            </span>
                                                                        ) : (
                                                                            <span className="text-surface-500">
                                                                                -
                                                                            </span>
                                                                        )}
                                                                    </td>
                                                                );
                                                            })}
                                                        <td className="py-2.5 text-center">
                                                            <span
                                                                className={clsx(
                                                                    "text-xs font-medium px-2 py-0.5 rounded-full",
                                                                    v.is_active
                                                                        ? "bg-success-light text-success"
                                                                        : "bg-surface-100 text-surface-400",
                                                                )}
                                                            >
                                                                {v.is_active
                                                                    ? "Active"
                                                                    : "Off"}
                                                            </span>
                                                        </td>
                                                        <td className="py-2.5">
                                                            <div className="flex items-center gap-1 justify-end">
                                                                {canEditImagesAndVariants && (
                                                                <button
                                                                    onClick={() =>
                                                                        setEditingVariant(
                                                                            v,
                                                                        )
                                                                    }
                                                                    className="btn-ghost btn-sm p-1"
                                                                    aria-label="Edit"
                                                                >
                                                                    <svg
                                                                        className="w-3.5 h-3.5"
                                                                        fill="none"
                                                                        viewBox="0 0 24 24"
                                                                        stroke="currentColor"
                                                                        strokeWidth={
                                                                            2
                                                                        }
                                                                    >
                                                                        <path
                                                                            strokeLinecap="round"
                                                                            strokeLinejoin="round"
                                                                            d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"
                                                                        />
                                                                    </svg>
                                                                </button>
                                                                )}
                                                                {!v.is_default && canEditImagesAndVariants && (
                                                                    <button
                                                                        onClick={() =>
                                                                            setDeletingVariant(
                                                                                v,
                                                                            )
                                                                        }
                                                                        className="btn-ghost btn-sm p-1 text-danger hover:bg-danger-light"
                                                                        aria-label="Delete"
                                                                    >
                                                                        <svg
                                                                            className="w-3.5 h-3.5"
                                                                            fill="none"
                                                                            viewBox="0 0 24 24"
                                                                            stroke="currentColor"
                                                                            strokeWidth={
                                                                                2
                                                                            }
                                                                        >
                                                                            <path
                                                                                strokeLinecap="round"
                                                                                strokeLinejoin="round"
                                                                                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                                                                            />
                                                                        </svg>
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                        </div>
                                        <div className="mt-3 pt-3 border-t border-surface-50">
                                            {canEditImagesAndVariants && (
                                            <button
                                                onClick={() =>
                                                    setVariantGenerator(true)
                                                }
                                                className="btn-ghost btn-sm text-xs text-brand-600"
                                            >
                                                + Generate more variants from
                                                attributes
                                            </button>
                                            )}
                                        </div>
                                    </>
                                )}
                            </div>
                        </div>
                    )}

                    {/* ── SEO TAB ─────────────────────────────────────────────────── */}
                    {activeTab === "seo" && (
                        <div className="card">
                            <div className="card-header">
                                <h3 className="text-sm font-semibold text-surface-900">
                                    Search Engine Optimisation
                                </h3>
                            </div>
                            <div className="card-body space-y-4">
                                {seoArr.fields.map((field, i) => {
                                    const metaTitle =
                                        watch(`seo.${i}.meta_title`) || "";
                                    const metaDesc =
                                        watch(`seo.${i}.meta_description`) ||
                                        "";
                                    return (
                                        <div
                                            key={field.id}
                                            className="space-y-3"
                                        >
                                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                                <Field
                                                    label={`Meta Title (${metaTitle.length}/60)`}
                                                >
                                                    <FieldInput
                                                        className="input"
                                                        {...register(
                                                            `seo.${i}.meta_title`,
                                                        )}
                                                        placeholder={
                                                            enName ||
                                                            "Product name"
                                                        }
                                                    />
                                                </Field>
                                                <Field label="Keywords">
                                                    <FieldInput
                                                        className="input"
                                                        {...register(
                                                            `seo.${i}.meta_keywords`,
                                                        )}
                                                        placeholder="ankara dress, fashion kenya"
                                                    />
                                                </Field>
                                            </div>
                                            <Field
                                                label={`Meta Description (${metaDesc.length}/160)`}
                                            >
                                                <FieldTextarea
                                                    className="input resize-none"
                                                    rows={2}
                                                    {...register(
                                                        `seo.${i}.meta_description`,
                                                    )}
                                                    placeholder="Compelling description for search results…"
                                                />
                                            </Field>
                                            {(metaTitle || enName) && (
                                                <div className="border border-line rounded-xl p-3 bg-surface-50 text-xs">
                                                    <p className="text-info-600 font-medium">
                                                        {metaTitle || enName} |
                                                        Bethany House
                                                    </p>
                                                    <p className="text-success-700">
                                                        bethanyhouse.co.ke/products/
                                                        {watch("slug") ||
                                                            "product-slug"}
                                                    </p>
                                                    <p className="text-surface-500 line-clamp-1 mt-0.5">
                                                        {metaDesc ||
                                                            "No description."}
                                                    </p>
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {/* ── MEASUREMENTS TAB ───────────────────────────────────────── */}
                    {activeTab === "features" && (
                        <>
                            <FeaturesTab
                                features={watch("features") ?? []}
                                onChange={(f) => setValue("features", f, { shouldDirty: true })}
                            />
                            <label className="mt-4 block space-y-1 text-sm">
                                <span>Product search aliases (one per line)</span>
                                <textarea className="w-full rounded-lg border border-surface-200 px-3 py-2"
                                    rows={3} value={(watch("aliases") ?? []).join("\n")}
                                    onChange={(e) => setValue("aliases", e.target.value.split("\n"), { shouldDirty: true })} />
                            </label>
                            <CatalogMetadataEditor
                                value={watch("catalog_metadata") ?? {}}
                                onChange={(value) => setValue("catalog_metadata", value, { shouldDirty: true })}
                            />
                        </>
                    )}

                    {/* Keep both profile drafts mounted while navigating between product tabs. */}
                    <div hidden={activeTab !== "measurements"}>
                        <MeasurementProfilesTab
                            key={isEditing ? id : "new"}
                            productId={isEditing ? Number(id) : null}
                            profiles={(product as typeof product & { measurement_profiles?: Record<ProfileName, ProfileMeasurementField[] | null> | null })?.measurement_profiles}
                            versions={(product as typeof product & { measurement_profile_versions?: Partial<Record<ProfileName, string>> })?.measurement_profile_versions}
                            legacyFields={watch("measurements") ?? []}
                            canEdit={canEditImagesAndVariants}
                            onDirtyChange={setMeasurementDirty}
                        />
                        <details className="mt-5 rounded-2xl border border-surface-200 bg-white p-4">
                            <summary className="cursor-pointer text-sm font-semibold text-surface-800">Existing shared measurement fields</summary>
                            <p className="my-3 text-sm text-surface-600">These fields are the earlier shared list used by older workflows. They are separate from the Men and Ladies sheets above and are saved with the product. The preset buttons below replace the shared list's standard fields.</p>
                            <MeasurementsTab
                                measurements={watch("measurements") ?? []}
                                onChange={(m) => setValue("measurements", m, { shouldDirty: true })}
                            />
                        </details>
                    </div>

                    {activeTab === "stages" && (
                        <ProductionStagesTab
                            selected={watch("production_stage_ids") ?? []}
                            onChange={(ids) => setValue("production_stage_ids", ids, { shouldDirty: true })}
                        />
                    )}

                    {/* ── BOM TAB ─────────────────────────────────────────────────── */}
                    {activeTab === "bom" &&
                        (isEditing ? (
                            <BomTab
                                productId={Number(id)}
                                variants={(product?.variants ?? []).map(
                                    (v) => ({
                                        id: v.id,
                                        variant_name: v.variant_name,
                                        sku: v.sku,
                                    }),
                                )}
                            />
                        ) : (
                            <div className="card">
                                <div className="card-body text-center py-10">
                                    <p className="text-sm text-surface-500 mb-1">
                                        Save the product first
                                    </p>
                                    <p className="text-xs text-surface-400">
                                        Create the product, then come back here
                                        to define its Bill of Materials.
                                    </p>
                                </div>
                            </div>
                        ))}
                </div>
                <div className="w-full xl:w-64 xl:shrink-0 space-y-3">
                    {/* SKU - with auto-generate */}
                    <div className="card p-3 space-y-2">
                        <div className="flex items-center justify-between">
                            <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider">
                                SKU
                            </p>
                            {!isEditing && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSkuManual(false);
                                        const category = categories.find(
                                            (c) =>
                                                c.id === watch("category_id"),
                                        );
                                        setValue(
                                            "sku",
                                            generateSku(
                                                category?.name_en ?? "",
                                                watchedName,
                                            ),
                                        );
                                    }}
                                    className="text-2xs text-brand-500 hover:text-brand-700 hover:underline"
                                    title="Re-generate SKU from category and name"
                                >
                                    ↺ Auto
                                </button>
                            )}
                        </div>
                        <input
                            className={`input text-sm font-mono uppercase ${errors.sku ? "input-error" : ""}`}
                            {...register("sku", {
                                onChange: (e) => {
                                    setValue("sku", e.target.value.toUpperCase(), { shouldValidate: true });
                                    setSkuManual(true);
                                },
                            })}
                            placeholder="BH-001"
                        />
                        {errors.sku && (
                            <p className="text-2xs text-danger">
                                {errors.sku.message}
                            </p>
                        )}
                        {!isEditing && !skuManual && watchedName && (
                            <p className="text-2xs text-surface-400">
                                Auto-generated · type to override
                            </p>
                        )}
                    </div>

                    {/* Flags */}
                    <div className="card p-3 space-y-2">
                        <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-1">
                            Flags
                        </p>
                        <label className="flex items-center gap-2 cursor-pointer">
                            <input
                                type="checkbox"
                                className="accent-brand-500"
                                checked={watch("is_featured")}
                                onChange={(e) =>
                                    setValue("is_featured", e.target.checked, { shouldDirty: true })
                                }
                            />
                            <span className="text-sm text-surface-700">
                                Featured
                            </span>
                        </label>
                        <label className="flex items-center gap-2 cursor-pointer">
                            <input
                                type="checkbox"
                                className="accent-brand-500"
                                checked={watch("is_producible")}
                                onChange={(e) => {
                                    setValue("is_producible", e.target.checked, { shouldDirty: true });
                                    // If turning off production, jump back to content tab
                                    if (!e.target.checked) setActiveTab("content");
                                }}
                            />
                            <span className="text-sm text-surface-700">
                                Needs Production
                            </span>
                        </label>
                        <Field label="Low Stock Alert">
                            <FieldInput
                                className="input text-sm py-1"
                                type="number"
                                min="0"
                                {...register("low_stock_threshold")}
                            />
                        </Field>
                    </div>

                    {/* Shipping */}
                    <div className="card">
                        <div className="px-3 py-2 border-b border-line">
                            <p className="text-xs font-semibold text-surface-500 uppercase tracking-wider">
                                Shipping
                            </p>
                        </div>
                        <div className="p-3 grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-2">
                            <Field label="Weight kg">
                                <FieldInput
                                    className="input text-sm py-1"
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    {...register("weight")}
                                    placeholder="0.00"
                                />
                            </Field>
                            <Field label="Length cm">
                                <FieldInput
                                    className="input text-sm py-1"
                                    type="number"
                                    step="0.1"
                                    min="0"
                                    {...register("length")}
                                    placeholder="0.0"
                                />
                            </Field>
                            <Field label="Width cm">
                                {" "}
                                <FieldInput
                                    className="input text-sm py-1"
                                    type="number"
                                    step="0.1"
                                    min="0"
                                    {...register("width")}
                                    placeholder="0.0"
                                />
                            </Field>
                            <Field label="Height cm">
                                <FieldInput
                                    className="input text-sm py-1"
                                    type="number"
                                    step="0.1"
                                    min="0"
                                    {...register("height")}
                                    placeholder="0.0"
                                />
                            </Field>
                        </div>
                    </div>

                    {/* Info panel */}
                    {isEditing && product && (
                        <div className="card p-3 space-y-1.5 text-xs">
                            <p className="font-semibold text-surface-500 uppercase tracking-wider text-2xs mb-1">
                                Info
                            </p>
                            <div className="flex justify-between">
                                <span className="text-surface-400">Images</span>
                                <span className="text-surface-700">
                                    {images.length}
                                </span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-surface-400">
                                    Variants
                                </span>
                                <span className="text-surface-700">
                                    {product.variants?.length ?? 0}
                                </span>
                            </div>
                            <div className="flex justify-between">
                                <span className="text-surface-400">
                                    Created
                                </span>
                                <span className="text-surface-700">
                                    {new Date(
                                        product.created_at,
                                    ).toLocaleDateString("en-GB", {
                                        day: "numeric",
                                        month: "short",
                                    })}
                                </span>
                            </div>
                            {product.published_at && (
                                <div className="flex justify-between">
                                    <span className="text-surface-400">
                                        Published
                                    </span>
                                    <span className="text-surface-700">
                                        {new Date(
                                            product.published_at,
                                        ).toLocaleDateString("en-GB", {
                                            day: "numeric",
                                            month: "short",
                                        })}
                                    </span>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>

            {/* Variant generator */}
            {isEditing && (
                <VariantGenerator
                    open={variantGenerator}
                    onClose={() => setVariantGenerator(false)}
                    productId={Number(id)}
                    currencies={currencies}
                    productSku={watch("sku") || product?.sku || ""}
                    productName={watch("translations.0.name") || product?.translations?.[0]?.name || ""}
                    productPrices={watch("prices") ?? []}
                    onSaved={() =>
                        qc.invalidateQueries({ queryKey: ["product", id] })
                    }
                />
            )}

            {/* Edit single variant */}
            {editingVariant && isEditing && (
                <EditVariantModal
                    open={!!editingVariant}
                    onClose={() => setEditingVariant(null)}
                    productId={Number(id)}
                    editing={editingVariant}
                    currencies={currencies}
                    productPrices={watch("prices") ?? []}
                    onSaved={() =>
                        qc.invalidateQueries({ queryKey: ["product", id] })
                    }
                />
            )}

            {/* Delete variant confirm */}
            <ConfirmDialog
                open={!!deletingVariant}
                onClose={() => setDeletingVariant(null)}
                onConfirm={() =>
                    deletingVariant &&
                    deleteVariantMutation.mutate(deletingVariant.id)
                }
                isLoading={deleteVariantMutation.isPending}
                title="Delete Variant"
                message={`Delete "${deletingVariant?.variant_name}"? This cannot be undone.`}
                confirmLabel="Delete"
            />

            {/* Product image zoom */}
            <ImageZoomModal
                images={images}
                index={zoomedIndex}
                onNavigate={setZoomedIndex}
                onClose={() => setZoomedIndex(null)}
            />

            {/* Every change to this product, who made it and when (super admins).
                Prices and variants are their own records and appear on the Activity Log. */}
            {isEditing && <RecordHistory type="product" id={Number(id)} />}
        </div>
    );
}
