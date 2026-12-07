<?php

namespace App\Services\Connector;

use App\Models\User;
use App\Support\ReportPages;
use Illuminate\Routing\Route as RoutingRoute;
use Illuminate\Support\Facades\Route;

/**
 * The reports the connector may read: every GET under /api/v1/admin/reports/
 * that names a report page, read from the route table itself. No list is kept
 * here to drift from the routes — a report added tomorrow is offered, a report
 * removed is gone — and each one is still decided by its own middleware when
 * it is read (page permission, money pages, snapshot, window).
 *
 * Left out by shape, not by name: files (pdf/…, anything asked for as CSV),
 * and the schedules and outreach log, which are settings and a send log
 * rather than reports.
 */
final class ReportCatalog
{
    public const PREFIX = 'api/v1/admin/reports/';

    private const NOT_REPORTS = ['schedules', 'outreach-log'];

    /** Query keys that turn a report into a file, or mean nothing to a reader. */
    public const DROPPED_QUERY = ['export', 'format', 'download', 'csv', 'pdf'];

    /**
     * @return list<array{report: string, page: string, parameters: list<string>}>
     */
    public static function all(): array
    {
        $out = [];
        foreach (Route::getRoutes() as $route) {
            /** @var RoutingRoute $route */
            if (! in_array('GET', $route->methods(), true) || ! str_starts_with($route->uri(), self::PREFIX)) {
                continue;
            }
            $name = substr($route->uri(), strlen(self::PREFIX));
            if ($name === '' || str_starts_with($name, 'pdf/') || in_array(explode('/', $name)[0], self::NOT_REPORTS, true)) {
                continue;
            }
            $page = self::pageOf($route);
            if ($page === null) {
                continue;
            }
            $out[$name] = ['report' => $name, 'page' => $page, 'parameters' => $route->parameterNames()];
        }
        ksort($out);

        return array_values($out);
    }

    /** The catalogue as this person may read it. */
    public static function for(User $user): array
    {
        return array_values(array_filter(self::all(), fn (array $r) => self::pageOpenTo($user, $r['page'])));
    }

    /**
     * The catalogue entry a requested path belongs to, or null. "drill/revenue"
     * matches "drill/{metric}"; nothing with "..", a query or a scheme matches.
     */
    public static function match(string $path): ?array
    {
        $path = trim($path, "/ \t\n\r");
        if ($path === '' || ! preg_match('#\A[A-Za-z0-9_\-]+(/[A-Za-z0-9_\-]+)*\z#', $path)) {
            return null;
        }
        foreach (self::all() as $entry) {
            $pattern = '#\A' . preg_replace('#\\\{[^}]+\\\}#', '[A-Za-z0-9_\-]+', preg_quote($entry['report'], '#')) . '\z#';
            if (preg_match($pattern, $path)) {
                return $entry;
            }
        }

        return null;
    }

    private static function pageOf(RoutingRoute $route): ?string
    {
        foreach ($route->gatherMiddleware() as $m) {
            if (is_string($m) && str_starts_with($m, 'report.page:')) {
                return substr($m, strlen('report.page:'));
            }
        }

        return null;
    }

    /** 'any' and 'drill' are decided per request by the route itself. */
    private static function pageOpenTo(User $user, string $page): bool
    {
        if (! isset(ReportPages::PAGES[$page])) {
            return ReportPages::canViewAny($user, ReportPages::keys());
        }

        return ReportPages::canView($user, $page);
    }
}
