<?php

namespace App\Support;

use App\Models\User;
use Laravel\Sanctum\PersonalAccessToken;

/**
 * The Claude connector's token (owner, 2026-12-07): the owner's own Sanctum
 * token carrying the single ability `connector`. It reaches /api/v1/mcp and
 * nothing else (ConnectorTokensStayAtTheConnector), reads reports and writes
 * nothing, and lives for a fixed number of days instead of a session's idle
 * and absolute limits. Built the way the clock-in kiosk token is.
 *
 * It is the OWNER's token on purpose: every report it reads is decided by the
 * rules that already decide what the owner sees (ReportPages, FinancialVisibility),
 * so there is no second account whose role has to be kept in step.
 */
final class ConnectorToken
{
    public const ABILITY = 'connector';

    /** One per person; the name is how it is found again. */
    public const NAME = 'claude-connector';

    /** Marks the connector's own read of a report, inside one request. */
    public const INTERNAL = 'connector.internal';

    public static function isConnectorOnly(?PersonalAccessToken $token): bool
    {
        $abilities = $token ? (array) ($token->abilities ?? []) : [];

        return $abilities !== [] && ! in_array('*', $abilities, true) && in_array(self::ABILITY, $abilities, true);
    }

    /** Who may hold one: the owner, while the connector is switched on. */
    public static function mayHold(?User $user): bool
    {
        return (bool) config('security.connector.enabled', true)
            && $user !== null
            && $user->status === 'active'
            && FinancialVisibility::isOwner($user);
    }

    public static function days(): int
    {
        return max(1, (int) config('security.connector.days', 90));
    }
}
