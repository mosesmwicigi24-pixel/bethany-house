<?php

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Request;
use App\Http\Middleware\EnsureStaff;
use App\Http\Middleware\EnsureTwoFactorIsSetup;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        commands: __DIR__.'/../routes/console.php',
        channels: __DIR__.'/../routes/channels.php',
        api: __DIR__.'/../routes/api.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware): void {
        // Trust the reverse proxy, so $request->ip() is the REAL client.
        //
        // Without this, Laravel reports the immediate peer — the Docker bridge
        // gateway nginx connects from — for every single request on the box.
        // Twelve places depend on that value, and all of them were wrong:
        //
        //   • SEVEN rate limiters key ->by($request->ip()), including
        //     'auth' at Limit::perMinute(5). One shared bucket meant ANY five
        //     failed logins anywhere in the company locked out EVERYONE for
        //     the rest of that minute. Five attempts is a sane per-person
        //     limit and a crippling per-company one.
        //   • AuditLog::ip_address recorded the gateway, so the audit trail
        //     could not attribute an action to where it came from.
        //   • ValidateApiKey and RestrictToIPs compare $request->ip() against
        //     an allowlist. Both were matching on the gateway address, so an
        //     IP allowlist either admitted every client or none — it could
        //     never do the job it exists for.
        //   • RoleMiddleware and LogApiRequests logged the gateway on every
        //     security event.
        //
        // Trusting the proxy is safe here specifically because the container
        // publishes to 127.0.0.1:8010 — loopback only. Nothing off the box can
        // reach Laravel directly, so X-Forwarded-For cannot be spoofed from
        // outside. Private ranges are listed explicitly rather than using '*',
        // so this stays correct if the app is ever exposed more widely.
        $middleware->trustProxies(
            at: ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
            headers: Request::HEADER_X_FORWARDED_FOR
                | Request::HEADER_X_FORWARDED_HOST
                | Request::HEADER_X_FORWARDED_PORT
                | Request::HEADER_X_FORWARDED_PROTO,
        );

        $middleware->alias([
            'api.key'    => \App\Http\Middleware\ValidateApiKey::class,
            'role'       => \App\Http\Middleware\RoleMiddleware::class,
            'permission' => \Spatie\Permission\Middleware\PermissionMiddleware::class,
            'role_or_permission' => \Spatie\Permission\Middleware\RoleOrPermissionMiddleware::class,
            'ensure.2fa' => EnsureTwoFactorIsSetup::class,
            // The staff boundary on the whole /admin/* API. canAccessAdmin()
            // (isSystem || isStaff) was enforced only at admin login; without
            // this, any authenticated user — a self-registered customer
            // included — reached every admin route lacking a per-route
            // permission gate.
            'ensure.staff' => EnsureStaff::class,
            // One date contract for Reports, whichever spelling the caller
            // knows — see the class docblock (D4).
            'report.window' => \App\Http\Middleware\NormalisesReportWindow::class,
            // Every figure on a report from the same instant (cycle 8).
            'report.snapshot' => \App\Http\Middleware\ReadsOneSnapshot::class,
            // Customer phones and emails need customers.view (owner, cycle 9).
            'report.contacts' => \App\Http\Middleware\RedactsCustomerContacts::class,
            // One permission per report page, and the export rule for that
            // page (role hardening 3A) — see App\Support\ReportPages.
            'report.page'   => \App\Http\Middleware\RequiresReportPage::class,
            'report.export' => \App\Http\Middleware\RequiresReportExport::class,
            // Reports are business-wide for whoever may read them (owner,
            // 2026-10-03): lifts the Phase 4A outlet/own row scope for the
            // section, nothing else.
            'report.business_wide' => \App\Http\Middleware\ReportsAreBusinessWide::class,
            'money.today' => \App\Http\Middleware\LimitsMoneyWindowToToday::class,
            // Customer phones, emails and addresses by role on the
            // operational screens (Phase 4A) — see CustomerContacts::policyFor.
            'contacts.mask' => \App\Http\Middleware\MasksCustomerContacts::class,
            // The owner's accounts never work the till (role hardening 1B).
            // A route middleware, because Gate::before lets super_admin past
            // every permission — see the class docblock.
            'owner.no_transact' => \App\Http\Middleware\OwnerDoesNotTransact::class,
            // Privileged actions need a recent re-confirmation of identity on
            // this session (Phase 4C, role plan §12.3).
            'step.up' => \App\Http\Middleware\RequireStepUp::class,
            // One product's writes: own products / drafts unless the role says more.
            'product.editable' => \App\Http\Middleware\EnsureProductEditable::class,
            // The super_admin's alone, by role — the same test as
            // DiscountRule::isOwner() (see the class docblock).
            'owner.only' => \App\Http\Middleware\RequiresOwnerRole::class,
        ]);

        // Every staff API call → request_logs (who looked at what). Staff-only
        // and written after the response is sent; see the class docblock.
        // Then every file a staff member takes → DownloadGate (approval,
        // export id, archive, the owner's silent copy). After the request
        // logger, so a held attempt still shows as a staff call.
        $middleware->api(append: [
            // A kiosk token (People C2) reaches /admin/kiosk/* and nothing else.
            \App\Http\Middleware\KioskTokensStayAtTheKiosk::class,
            // The Claude connector's token reaches /mcp and nothing else.
            \App\Http\Middleware\ConnectorTokensStayAtTheConnector::class,
            \App\Http\Middleware\AuditStaffRequests::class,
            \App\Http\Middleware\DownloadGate::class,
            // A 403 on a sensitive route → activity_log authorization_denied (4D).
            \App\Http\Middleware\RecordsDeniedAuthorizations::class,
        ]);

        // Configure authentication redirects
        $middleware->redirectGuestsTo(function ($request) {
            if ($request->is('admin/*') || $request->is('admin')) {
                return route('admin.login');
            }
            return route('admin.login');
        });
    })
    ->withCommands([
        \App\Console\Commands\RunIntelligenceChecks::class,
        \App\Console\Commands\SendEodReports::class,
        \App\Console\Commands\SendOverdueProductionNotifications::class,
        \App\Console\Commands\RemindOpenTills::class,
        \App\Console\Commands\PurgeOldActivityLogs::class,
        \App\Console\Commands\RunScheduledBackups::class,
        \App\Console\Commands\SealAuditTrail::class,
        \App\Console\Commands\MergeDuplicateCustomers::class,
        \App\Console\Commands\UnmergeCustomers::class,
        \App\Console\Commands\VerifyAuditTrail::class,
        \App\Console\Commands\SendAuditDigest::class,
        \App\Console\Commands\PruneDownloadArchive::class,
        \App\Console\Commands\UnlockAccount::class,
    ])
    ->withSchedule(function (\Illuminate\Console\Scheduling\Schedule $schedule): void {
        // EoD report delivery — runs every minute, command handles time-of-day
        // and already-sent checks internally so no duplicate sends occur.
        $schedule->command('eod:send-reports')->everyMinute();

        $schedule->command('notifications:overdue-production')->dailyAt('08:00');

        // The morning check (owner, 2026-10-15): nudge cashiers whose till is
        // still open at night; list tills left open overnight for managers.
        $schedule->command('tills:remind-open --evening')->dailyAt('21:30')->withoutOverlapping();
        $schedule->command('tills:remind-open --morning')->dailyAt('07:45')->withoutOverlapping();
        // Retention prunes request_logs only; the activity log is permanent.
        $schedule->command('logs:purge-old')->weekly();

        // Audit-trail seal chain: seal last night's rows, re-check the last
        // week nightly and the whole history weekly (AuditSealer).
        $schedule->command('audit:seal')->dailyAt('00:20')->withoutOverlapping();
        $schedule->command('audit:verify --days=7')->dailyAt('00:40')->withoutOverlapping();
        $schedule->command('audit:verify')->weeklyOn(0, '01:30')->withoutOverlapping();

        // The owner's morning email: yesterday's downloads (invoices, quotations
        // and receipts listed here rather than one email each), requests waiting,
        // security events, and the seal fingerprints — a copy off the server.
        $schedule->command('audit:daily-digest')->dailyAt('06:30')->withoutOverlapping();
        $schedule->command('downloads:prune-archive')->weeklyOn(0, '02:00')->withoutOverlapping();

        // Scheduled database backups — runs every minute, the command itself
        // checks the backup_schedules config row and only actually performs a
        // backup once per configured slot (time of day + frequency), so this
        // is cheap on every tick that isn't due and lets the schedule be
        // reconfigured from the admin UI without redeploying.
        $schedule->command('database:run-scheduled-backups')
            ->everyMinute()
            ->withoutOverlapping();
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        // A record that is not there — usually because someone deleted it
        // while another tab still had it open. The bare Laravel text ("No
        // query results for model [App\\Models\\Product] 130") told nobody
        // anything (owner, 2026-10-06). Same 404, words a person can act on:
        // when it was deleted and where to restore it, or that it is gone.
        $exceptions->render(function (\Symfony\Component\HttpKernel\Exception\NotFoundHttpException $e, \Illuminate\Http\Request $request) {
            $missing = $e->getPrevious();
            if (! $missing instanceof \Illuminate\Database\Eloquent\ModelNotFoundException
                || ! ($request->expectsJson() || $request->is('api/*'))) {
                return null;
            }

            return \App\Support\MissingRecordMessage::response($missing);
        });

        // SQLSTATE 57014 = a query cancelled by statement_timeout — the ceiling
        // ReadsOneSnapshot puts on a report (cycle 9). It is not a server fault
        // to be hidden behind "Server Error": it is an answer the reader can
        // act on. 503, because the same request on a narrower window will work.
        $exceptions->render(function (\Illuminate\Database\QueryException $e, \Illuminate\Http\Request $request) {
            if ((string) ($e->errorInfo[0] ?? $e->getCode()) !== '57014') {
                return null;
            }

            return response()->json([
                'message' => 'This report took too long to produce. Narrow the date range and try again.',
                'reason'  => 'report_timeout',
            ], 503);
        });
    })->create();