<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\User;
use App\Models\PersonalAccessToken;
use App\Services\Auth\ManagedDevice\ProofFoundation;
use App\Services\Auth\ManagedDevice\ProofRejected;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;
use Throwable;

/** Experimental proof transport only: successful proof never grants trust. */
final class ManagedDeviceProofController extends Controller
{
    private function enabled(): void
    {
        // Two switches are required; both are hard false in shipped config.
        abort_unless(config('managed_device.enabled') === true && config('managed_device.http_enabled') === true, 404);
    }

    public function challenge(Request $request, ProofFoundation $proofs)
    {
        $this->enabled();
        if (array_diff(array_keys($request->all()), ['machine_id', 'browser'])) {
            throw ValidationException::withMessages(['request' => ['Unexpected fields.']]);
        }
        $data = $request->validate([
            'machine_id' => 'required|uuid',
            'browser' => 'required|in:Chrome,Safari',
        ]);
        $data['machine_id'] = Str::lower($data['machine_id']);
        try {
            $result = DB::transaction(function () use ($request, $data, $proofs) {
                // Serialize issuance for one user across workers. The nested
                // proof transaction rechecks and locks the same current user,
                // token, machine and association before creating a challenge.
                $user = User::query()->whereKey($request->user()->id)->lockForUpdate()->first();
                if (!$user || !$user->canAccessAdmin() || $user->status !== 'active') throw new ProofRejected('Unavailable');
                $live = DB::table('managed_device_challenges')->where('user_id', $user->id)
                    ->where('expires_at', '>', now()->utc()->format('Y-m-d H:i:s.uP'))->count();
                if ($live >= 5) return null;
                $association = DB::table('managed_machine_accounts as a')->join('managed_machines as m', 'a.machine_id', '=', 'm.id')
                    ->where('a.user_id', $user->id)->where('a.machine_id', $data['machine_id'])
                    ->whereNull('a.revoked_at')->whereNull('m.revoked_at')->first(['a.id']);
                if (!$association) throw new ProofRejected('Unavailable');
                // Keep the authenticated actor (including its current token),
                // never the freshly loaded model that lacks a bearer binding.
                return $proofs->issue($request->user(), $data['machine_id'], $association->id, $data['browser']);
            });
            if ($result === null) return response()->json(['message' => 'Try again later.'], 429)->header('Retry-After', '60');
            return response()->json($result);
        } catch (ProofRejected) {
            return response()->json(['message' => 'Device proof unavailable.'], 404);
        } catch (Throwable) {
            // Do not log tokens, signed challenges, proof bytes or SQL bindings.
            Log::error('managed-device proof challenge unavailable');
            return response()->json(['message' => 'Device proof temporarily unavailable.'], 503);
        }
    }

    public function verify(Request $request, string $challengeId, ProofFoundation $proofs)
    {
        $this->enabled();
        if (array_diff(array_keys($request->all()), ['proof'])) {
            throw ValidationException::withMessages(['request' => ['Unexpected fields.']]);
        }
        $data = $request->validate(['proof' => ['required', 'string', 'max:144', 'regex:/\A[A-Za-z0-9_-]+\z/D']]);
        $token = $request->user()->currentAccessToken();
        if (!$token instanceof PersonalAccessToken || !$token->exists) return response()->json(['message' => 'Device proof unavailable.'], 404);
        try {
            $row = DB::table('managed_device_challenges')->where('id', $challengeId)->where('user_id', $request->user()->id)
                ->where('token_id', $token->id)->first(['machine_id', 'association_id']);
            if (!$row) return response()->json(['message' => 'Device proof unavailable.'], 404);
            $proofs->consume($request->user(), $row->machine_id, $row->association_id, $challengeId, $data['proof']);
            return response()->json(['proof_valid' => true, 'session_trusted' => false]);
        } catch (ProofRejected) {
            return response()->json(['message' => 'Device proof unavailable.'], 404);
        } catch (Throwable) {
            Log::error('managed-device proof verification unavailable');
            return response()->json(['message' => 'Device proof temporarily unavailable.'], 503);
        }
    }
}
