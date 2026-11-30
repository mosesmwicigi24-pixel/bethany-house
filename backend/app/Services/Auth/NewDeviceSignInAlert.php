<?php

namespace App\Services\Auth;

use App\Models\User;
use App\Notifications\NewDeviceSignInNotification;
use App\Services\NotificationService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

/** Alert after a completed sign-in; a client-supplied ID is never authentication proof. */
class NewDeviceSignInAlert
{
    public function isUnassociated(User $user, Request $request): bool
    {
        $links = DB::table('device_user')->where('user_id', $user->id);
        $hasHistory = (clone $links)->exists()
            || DB::table('device_account_history')->where('user_id', $user->id)->exists()
            || DB::table('login_devices')->where('user_id', $user->id)->exists()
            || DB::table('activity_log')->where('subject_type', get_class($user))->where('subject_id', $user->id)->where('event', 'device_removed')->exists();
        if (!$hasHistory) return false; // first observed sign-in has no comparison
        $device = app(Devices::class)->find($request);
        if (!$device) return true; // absent, malformed or new browser ID
        return !(clone $links)->where('device_id', $device->id)
            ->where(fn ($q) => $q->whereNull('association_status')->orWhereIn('association_status', ['accepted', 'legacy']))->exists();
    }

    public function notify(User $user, ?string $eventId): void
    {
        try {
            $ids = DB::table('model_has_roles')->where('model_type', $user->getMorphClass())
                ->whereIn('role_id', DB::table('roles')->where('name', 'super_admin')->where('guard_name', 'sanctum')->select('id'))
                ->select('model_id');
            $recipients = User::whereIn('id', $ids)->where('status', 'active')->get();
            NotificationService::deliver($recipients, new NewDeviceSignInNotification([
                'event_id' => $eventId,
            ]));
        } catch (\Throwable $e) {
            Log::error('new-device sign-in alert could not be scheduled', ['user_id' => $user->id, 'error' => $e->getMessage()]);
        }
    }
}
