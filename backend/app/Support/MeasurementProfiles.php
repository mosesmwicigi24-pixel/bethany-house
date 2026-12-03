<?php

namespace App\Support;

use App\Models\Product;

/** Separate garment-pattern sheets; legacy product measurements remain intact. */
final class MeasurementProfiles
{
    public const NAMES = ['men', 'ladies'];

    /** A missing key is unconfigured; an empty array is deliberately configured. */
    public static function sheets(?array $profiles): array
    {
        return [
            'men' => $profiles['men'] ?? null,
            'ladies' => $profiles['ladies'] ?? null,
        ];
    }

    public static function version(?array $fields): string
    {
        return hash('sha256', json_encode($fields, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION));
    }

    public static function versions(?array $profiles): array
    {
        $sheets = self::sheets($profiles);
        return ['men' => self::version($sheets['men']), 'ladies' => self::version($sheets['ladies'])];
    }

    /** Existing production displays treat a key normalizing to gender as metadata. */
    public static function reservedName(string $name): bool
    {
        return preg_replace('/[^a-z]/', '', mb_strtolower($name)) === 'gender';
    }

    /**
     * Validate a profile-aware measurement snapshot. Legacy requests do not
     * call this and retain their existing behavior.
     *
     * @return array{values?: array, snapshot?: array, error?: string, status?: int}
     */
    public static function snapshot(Product $product, string $profile, string $version, array $values): array
    {
        if (!in_array($profile, self::NAMES, true)) return ['error' => 'Choose a valid measurement sheet.', 'status' => 422];
        $fields = self::sheets($product->measurement_profiles)[$profile];
        if ($fields === null) return ['error' => 'This measurement sheet is not configured.', 'status' => 422];
        if (!hash_equals(self::version($fields), $version)) return ['error' => 'The measurement sheet changed. Reload and review your measurements.', 'status' => 409];
        if (count($values) > 30) return ['error' => 'Too many measurement values.', 'status' => 422];
        foreach ($values as $name => $_) {
            if (self::reservedName((string) $name)) return ['error' => 'The measurement sheet selection cannot be entered as a measurement.', 'status' => 422];
            if ((!is_string($_) && !is_numeric($_) && $_ !== null) || mb_strlen((string) $name) > 100 || mb_strlen((string) $_) > 50) {
                return ['error' => 'A measurement value is invalid.', 'status' => 422];
            }
        }
        $missing = [];
        foreach ($fields as $field) {
            $name = (string) ($field['name'] ?? '');
            if (!empty($field['required']) && (!array_key_exists($name, $values) || trim((string) $values[$name]) === '')) $missing[] = $name;
        }
        if ($missing) return ['error' => 'Missing required measurements: ' . implode(', ', $missing), 'status' => 422];
        $values['gender'] = $profile;
        return ['values' => $values, 'snapshot' => ['profile' => $profile, 'version' => $version, 'fields' => $fields]];
    }
}
