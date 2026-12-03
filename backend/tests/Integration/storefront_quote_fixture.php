<?php

// This fixture is only for the disposable PostgreSQL database in CI. Never
// let a test setup or price change point at a developer or production DB.
if (getenv('APP_ENV') !== 'testing' || getenv('DB_DATABASE') !== 'quote_integration_test'
    || getenv('DB_HOST') !== '127.0.0.1' || getenv('CI') !== 'true') {
    fwrite(STDERR, "This fixture requires the isolated CI test database.\n");
    exit(1);
}

require __DIR__ . '/../../vendor/autoload.php';
$app = require __DIR__ . '/../../bootstrap/app.php';
$app->make(\Illuminate\Contracts\Console\Kernel::class)->bootstrap();

use App\Models\Product;
use App\Models\ProductPrice;
use App\Models\ProductTranslation;
use App\Models\ProductVariant;
use Illuminate\Support\Facades\DB;

if (DB::selectOne('select current_database() as name')->name !== 'quote_integration_test') {
    fwrite(STDERR, "Unexpected database connection.\n");
    exit(1);
}

$action = $argv[1] ?? '';
if ($action === 'create') {
    $product = Product::factory()->create([
        'slug' => 'ci-quote-variant', 'product_type' => 'variable',
        'status' => 'active', 'published_at' => now()->subDay(),
    ]);
    ProductTranslation::create(['product_id' => $product->id, 'language_code' => 'en', 'name' => 'CI test collar']);
    ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 1000]);
    $variant = ProductVariant::create(['product_id' => $product->id, 'sku' => $product->sku . '-8',
        'variant_name' => '8 inches', 'attributes' => ['Size' => '8'], 'is_active' => true]);
    DB::table('product_prices')->insert(['product_id' => $product->id, 'product_variant_id' => $variant->id,
        'currency_code' => 'KES', 'regular_price' => 1500, 'created_at' => now(), 'updated_at' => now()]);
    DB::table('product_variants')->where('id', $variant->id)->update(['price_override_mode' => 'custom']);
    echo json_encode(['product_id' => $product->id, 'variant_id' => $variant->id, 'slug' => $product->slug], JSON_THROW_ON_ERROR);
} elseif ($action === 'create-profile') {
    $product = Product::factory()->create([
        'slug' => 'ci-quote-measurements', 'product_type' => 'simple',
        'status' => 'active', 'published_at' => now()->subDay(), 'is_producible' => true,
    ]);
    $product->measurement_profiles = [
        'men' => [['name' => 'Chest', 'unit' => 'in', 'required' => true]],
        'ladies' => [['name' => 'Bust', 'unit' => 'in', 'required' => true]],
    ];
    $product->save();
    ProductTranslation::create(['product_id' => $product->id, 'language_code' => 'en', 'name' => 'CI tailored gown']);
    ProductPrice::create(['product_id' => $product->id, 'currency_code' => 'KES', 'regular_price' => 2400]);
    echo json_encode(['product_id' => $product->id, 'slug' => $product->slug], JSON_THROW_ON_ERROR);
} elseif ($action === 'profile-result') {
    $order = DB::table('orders')->where('client_request_id', 'ci-profile-accepted')->first();
    if (!$order) throw new RuntimeException('Expected profile-aware test order.');
    $lines = DB::table('order_items')->where('order_id', $order->id)->get();
    if ($lines->count() !== 1) throw new RuntimeException('Expected exactly one profile-aware order line.');
    $line = $lines->first();
    $job = DB::table('production_orders')->where('id', $line->production_order_id)->first();
    if (!$job) throw new RuntimeException('Expected a linked production job.');
    echo json_encode([
        'product_id' => $line->product_id,
        'snapshot' => json_decode($line->measurement_profile_snapshot, true, 512, JSON_THROW_ON_ERROR),
        'measurements' => json_decode($line->measurement_values, true, 512, JSON_THROW_ON_ERROR),
        'job_measurements' => json_decode($job->measurements, true, 512, JSON_THROW_ON_ERROR),
        'job_order_item_id' => $job->order_item_id,
        'order_item_id' => $line->id,
    ], JSON_THROW_ON_ERROR);
} elseif ($action === 'change-price') {
    $variant = ProductVariant::whereHas('product', fn ($q) => $q->where('slug', 'ci-quote-variant'))->firstOrFail();
    $updated = DB::table('product_prices')->where('product_variant_id', $variant->id)
        ->where('currency_code', 'KES')->update(['regular_price' => 1800]);
    if ($updated !== 1) throw new RuntimeException('Expected exactly one fixture price.');
    echo json_encode(['updated' => $updated], JSON_THROW_ON_ERROR);
} elseif ($action === 'counts') {
    echo json_encode(['orders' => DB::table('orders')->count(), 'customers' => DB::table('customers')->count()], JSON_THROW_ON_ERROR);
} else {
    fwrite(STDERR, "Unknown fixture action.\n");
    exit(1);
}
