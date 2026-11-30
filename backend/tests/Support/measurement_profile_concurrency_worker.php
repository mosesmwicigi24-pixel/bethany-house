<?php

require dirname(__DIR__, 2) . '/vendor/autoload.php';
$app = require dirname(__DIR__, 2) . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Http\Controllers\Api\ProductController;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;

[$script, $tag, $product, $profile, $version] = $argv;
DB::select("SELECT set_config('application_name', ?, false)", [$tag]);
try {
    $request = Request::create('/', 'PUT', [
        'fields' => [['name' => 'Bust', 'unit' => 'in', 'required' => true]],
        'expected_version' => $version,
    ]);
    $response = app(ProductController::class)->updateMeasurementProfile($request, (int) $product, $profile);
    echo json_encode(['status' => $response->getStatusCode()], JSON_THROW_ON_ERROR);
} catch (Throwable $e) {
    echo json_encode(['error' => get_class($e), 'message' => $e->getMessage()], JSON_THROW_ON_ERROR);
}
