<?php

// A separate PHP process supplies a genuinely independent PostgreSQL session.
// This is a test helper, never an application entry point.
require dirname(__DIR__, 2) . '/vendor/autoload.php';
$app = require dirname(__DIR__, 2) . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Models\ApprovalRequest;
use App\Models\ApprovalSignature;
use App\Models\ProductPrice;
use App\Models\User;
use App\Services\Approvals\ApprovalEngine;
use App\Services\Approvals\ProposalService;
use Illuminate\Http\Exceptions\HttpResponseException;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Notification;

[$script, $tag, $operation, $subject, $actor, $value] = $argv;
DB::select("SELECT set_config('application_name', ?, false)", [$tag]);
Notification::fake();
try {
    $user = User::findOrFail((int) $actor);
    if ($operation === 'propose') {
        $result = app(ProposalService::class)->propose('variant_price_override', (int) $subject,
            ['mode' => 'custom', 'kes_price' => (float) $value], $user);
        $outcome = ['outcome' => 'ok', 'status' => $result?->status];
    } elseif ($operation === 'approve') {
        $request = ApprovalRequest::findOrFail((int) $subject);
        $result = app(ApprovalEngine::class)->sign($request, $user, ApprovalSignature::APPROVED,
            null, (int) $request->approvable_id, (int) $request->version);
        $outcome = ['outcome' => 'ok', 'status' => $result->status];
    } elseif ($operation === 'insert-parent-eur') {
        $row = ProductPrice::create(['product_id' => (int) $subject, 'currency_code' => 'EUR', 'regular_price' => (float) $value]);
        $outcome = ['outcome' => 'ok', 'id' => $row->id];
    } else {
        throw new RuntimeException('Unknown concurrency worker operation.');
    }
} catch (HttpResponseException $e) {
    $outcome = ['outcome' => 'refused', 'status' => $e->getResponse()->getStatusCode(),
        'body' => $e->getResponse()->getData(true)];
} catch (Throwable $e) {
    $outcome = ['outcome' => 'error', 'type' => get_class($e), 'message' => $e->getMessage()];
}
echo json_encode($outcome, JSON_THROW_ON_ERROR);
