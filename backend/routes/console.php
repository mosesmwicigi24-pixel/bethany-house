<?php

use Illuminate\Foundation\Inspiring;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Schedule;

Artisan::command('inspire', function () {
    $this->comment(Inspiring::quote());
})->purpose('Display an inspiring quote');

// Delete expired optional sign-in locations; reads enforce expiry even if the
// scheduler is temporarily unavailable.
Schedule::call(fn () => app(\App\Services\Auth\SignInLocation::class)->purgeExpired())
    ->name('purge-expired-sign-in-locations')->everyMinute()->withoutOverlapping();

Schedule::call(fn () => app(\App\Services\Auth\ManagedDevice\PurgeExpiredProofs::class)->run())
    ->name('purge-expired-managed-device-proofs')->everyMinute()->withoutOverlapping();

// ── Intelligence checks — nightly at 07:00 ───────────────────────────────────
// Runs: budget warnings, churn risk summary, material shortage summary.
// Manual run: php artisan intelligence:run
// Dry run:    php artisan intelligence:run --dry-run

Schedule::command(\App\Console\Commands\SendInsightsDigest::class)
    ->dailyAt('07:30')
    ->timezone('Africa/Nairobi');

Schedule::command(\App\Console\Commands\RunIntelligenceChecks::class)
    ->dailyAt('07:00')
    ->withoutOverlapping()
    ->runInBackground()
    ->onFailure(function () {
        \Illuminate\Support\Facades\Log::error('[Intelligence] Nightly checks failed.');
    });

// ── Cross-channel engagement — pull Neema's message rollup nightly ───────────
Schedule::command(\App\Console\Commands\SyncChannelTouchpoints::class)
    ->dailyAt('06:30')
    ->timezone('Africa/Nairobi')
    ->withoutOverlapping()
    ->runInBackground();
// ── Replenishment pings — daily at 10:00 Nairobi ─────────────────────────────
// WhatsApp reorder reminders for customers the Replenishment Radar says are
// due. Marketing sends are a CONSCIOUS OPT-IN: the closure no-ops silently
// until REPLENISHMENT_PINGS_ENABLED=true is set (config/services.php).
// Manual run: php artisan replenishment:send-pings --dry-run
Schedule::call(function () {
    if (!config('services.replenishment.pings_enabled')) {
        return; // disabled by default — see config/services.php
    }
    Artisan::call(\App\Console\Commands\SendReplenishmentPings::class);
})
    ->name('replenishment-send-pings')
    ->dailyAt('10:00')
    ->timezone('Africa/Nairobi')
    ->withoutOverlapping();

// ── Abandoned POS orders — NO LONGER CANCELLED AUTOMATICALLY ────────────────
// This used to run hourly, cancelling unpaid pending POS orders older than 24h.
// It cancelled 12 real orders worth KES 170,400 between July and August —
// including a KES 49,500 sale — each of them a customer a human had served and
// might still have closed.
//
// Owner's rule (2026-09-01): "The system should not cancel the receipts, only
// human should." So nothing here cancels anything. The signal the reaper
// existed for — which carts have gone stale — is better served by the Pending
// Queue (/sales/pending-queue), where a person sees the order, the customer and
// the age, and decides.
//
// The command survives for a human to run deliberately, and now refuses to
// cancel without --force. DO NOT re-add a schedule for it.

// ── Stock aging check — daily at 08:00 ───────────────────────────────────────
// Notifies procurement/owners when tracked units have sat unsold too long.
// Manual run: php artisan serials:check-aging
Schedule::command(\App\Console\Commands\CheckStockAging::class)
    ->dailyAt('08:00')
    ->withoutOverlapping()
    ->runInBackground();

// ── Interest-cart abandonment sweep — daily at 03:30 ─────────────────────────
// Live carts untouched for 14 days become `abandoned` (kept, never deleted —
// HUB_CONTRACT §7c). A returning customer's next cart sync revives the row.
// Manual run: php artisan interest-carts:sweep-abandoned --days=14
Schedule::command(\App\Console\Commands\SweepAbandonedInterestCarts::class)
    ->dailyAt('03:30')
    ->withoutOverlapping()
    ->runInBackground();

// ── Approval requests — hourly ───────────────────────────────────────────────
// A request pending more than 72 hours goes back to its maker (Phase 3B).
// Never approves anything. Manual run: php artisan approvals:expire
Schedule::command(\App\Console\Commands\ExpireApprovalRequests::class)
    ->hourly()
    ->withoutOverlapping();

// ── Scheduled proposals — every minute ──────────────────────────────────────
// A signed tax-rate, reporting-FX or settlement change takes effect at its
// effective_from, never before (Phase 3C). Manual run: php artisan proposals:apply-due
Schedule::command(\App\Console\Commands\ApplyDueProposals::class)
    ->everyMinute()
    ->withoutOverlapping();

// People C4: a checklist nobody did by its due time plus the grace is recorded as missed.
Schedule::command(\App\Console\Commands\FormsRemind::class)
    ->everyFifteenMinutes()
    ->withoutOverlapping();

// People C6: to-dos about to fall due remind their person; overdue ones tell the giver.
Schedule::command(\App\Console\Commands\TodosRemind::class)
    ->everyFiveMinutes()
    ->withoutOverlapping();

// People C3: scheduled Updates posts go out; birthdays and anniversaries each morning.
Schedule::command(\App\Console\Commands\UpdatesPublish::class)
    ->everyFiveMinutes()
    ->withoutOverlapping();
Schedule::command(\App\Console\Commands\PeopleCelebrations::class)
    ->dailyAt('07:05')
    ->withoutOverlapping();

// ── Time clock: close forgotten shifts at the cut-off (config/attendance.php) ─
Schedule::command(\App\Console\Commands\AttendanceAutoClockOut::class)
    ->everyFifteenMinutes()
    ->withoutOverlapping();

// ── People: staff documents about to expire (config: 30 days) ────────────────
Schedule::command(\App\Console\Commands\HrDocumentExpiry::class)
    ->dailyAt('07:15')
    ->withoutOverlapping();

// ── Roster: shift reminders an hour ahead (People PR 3) ──────────────────────
Schedule::command(\App\Console\Commands\RosterRemind::class)
    ->everyFifteenMinutes()
    ->withoutOverlapping();

// People C1: shift trails are kept attendance.trail_retention_days, then deleted.
Schedule::command(\App\Console\Commands\AttendancePruneTrails::class)
    ->dailyAt('03:40')
    ->withoutOverlapping();

// This worker consumes only the transactional Neema outbox, kept in the
// existing jobs table. The general application worker continues to use Redis.
Schedule::command('queue:work database --queue=neema-events --stop-when-empty --max-time=50')
    ->everyMinute()->withoutOverlapping(5);
