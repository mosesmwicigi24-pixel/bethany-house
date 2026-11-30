<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Services\ActivityLogService;
use App\Services\Auth\SignInLocation;
use Illuminate\Http\Request;

class SignInLocationController extends Controller
{
    /** This login's own token may provide a location decision once. */
    public function capture(Request $request, string $eventId, SignInLocation $locations)
    {
        $data = $request->validate([
            'status' => 'required|in:granted,denied,unavailable',
            'latitude' => 'required_if:status,granted|prohibited_unless:status,granted|numeric|between:-90,90',
            'longitude' => 'required_if:status,granted|prohibited_unless:status,granted|numeric|between:-180,180',
            'accuracy_m' => 'required_if:status,granted|prohibited_unless:status,granted|numeric|between:0,40000000',
            'captured_at' => 'required_if:status,granted|prohibited_unless:status,granted|date|after_or_equal:' . now()->subDay()->toIso8601String() . '|before_or_equal:' . now()->addMinutes(5)->toIso8601String(),
        ]);
        $token = $request->user()->currentAccessToken();
        if (!$token || !isset($token->id)) {
            return response()->json(['message' => 'Location request unavailable or expired.'], 404);
        }
        try {
            $saved = $locations->capture($request->user(), (int) $token->id, $eventId, $data);
        } catch (\Throwable $e) {
            // Never write coordinates or query bindings to application logs.
            \Illuminate\Support\Facades\Log::error('sign-in location could not be stored', ['user_id' => $request->user()->id, 'event_id' => $eventId]);
            return response()->json(['message' => 'Location is temporarily unavailable.'], 503);
        }
        if (!$saved) return response()->json(['message' => 'Location request unavailable or expired.'], 404);
        return response()->json(['message' => 'Location preference recorded.']);
    }

    /** Precise coordinates are visible only to a current super administrator. */
    public function show(Request $request, string $eventId, SignInLocation $locations)
    {
        abort_unless($request->user()->hasRole('super_admin', 'sanctum'), 403);
        $data = $locations->read($eventId);
        if (!$data) return response()->json(['message' => 'Location unavailable or expired.'], 404);
        ActivityLogService::log('sign_in_location_viewed', $request->user(), ['event_id' => $eventId], 'Sign-in location viewed', $request->user());
        return response()->json(['data' => $data]);
    }
}
