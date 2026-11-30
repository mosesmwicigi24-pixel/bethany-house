import type { PosMeasurementField, PosMeasurementProfile, PosMeasurementProfiles, PosMeasurementProfileVersions } from "@/api/pos";

export type ProfiledMeasurementItem = {
    measurement_profiles?: PosMeasurementProfiles | null;
    measurement_profile_versions?: PosMeasurementProfileVersions | null;
    measurement_profile?: PosMeasurementProfile;
    measurement_profile_version?: string;
    measurement_fields?: PosMeasurementField[];
    measurement_values?: Record<string, string>;
    measurement_profile_values?: Partial<Record<PosMeasurementProfile, Record<string, string>>>;
};

/** An empty array is a configured sheet; null is not configured. */
export function configuredProfiles(item: ProfiledMeasurementItem): PosMeasurementProfile[] {
    return (["men", "ladies"] as const).filter((name) => Array.isArray(item.measurement_profiles?.[name]));
}

/** Preserve each sheet's entered values while switching, without guessing a profile. */
export function selectMeasurementProfile<T extends ProfiledMeasurementItem>(item: T, profile: PosMeasurementProfile): T | null {
    const fields = item.measurement_profiles?.[profile];
    const version = item.measurement_profile_versions?.[profile];
    if (!Array.isArray(fields) || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)) return null;
    const values = { ...item.measurement_profile_values };
    if (item.measurement_profile) values[item.measurement_profile] = { ...item.measurement_values };
    return {
        ...item,
        measurement_profile: profile,
        measurement_profile_version: version,
        measurement_fields: fields.map((field) => ({ ...field })),
        measurement_values: { ...(values[profile] ?? {}) },
        measurement_profile_values: values,
    };
}

export function profileMeasurementProblem(item: ProfiledMeasurementItem): string | null {
    if (!configuredProfiles(item).length) return null;
    if (!item.measurement_profile || !item.measurement_profile_version || !item.measurement_fields) {
        return "Choose a measurement sheet before continuing.";
    }
    const missing = item.measurement_fields.filter((field) => field.required && !item.measurement_values?.[field.name]?.trim());
    return missing.length ? `Enter the required measurements: ${missing.map((field) => field.name).join(", ")}.` : null;
}

/** Profile-aware orders retain structured values; duplicating them in notes
 * would make a restored, unchanged production order appear modified. */
export function productionNotesForItem(item: ProfiledMeasurementItem & { production_notes?: string }): string {
    let notes = item.production_notes ?? "";
    if (!item.measurement_profile && item.measurement_fields?.length && item.measurement_values) {
        const summary = item.measurement_fields.map((field) =>
            `${field.name}: ${item.measurement_values?.[field.name] ?? "-"}${field.unit ? " " + field.unit : ""}`,
        ).join(", ");
        notes = summary + (notes ? " | " + notes : "");
    }
    return notes;
}
