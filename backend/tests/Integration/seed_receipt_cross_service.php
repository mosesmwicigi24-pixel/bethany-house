<?php
// Disposable integration fixture only. Run inside an isolated testing container.
require __DIR__ . '/../../vendor/autoload.php';
$app = require __DIR__ . '/../../bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
if (app()->environment() !== 'testing' || config('database.connections.pgsql.database') !== 'receipt_test' || config('database.connections.pgsql.host') !== 'codex-receipt-lookup-pg') {
    fwrite(STDERR, "Refusing to seed outside the designated disposable DB.\n"); exit(1);
}
Illuminate\Support\Facades\Artisan::call('permission:sync');
$user = App\Models\User::factory()->create(['email' => 'fixture-receipt@example.test', 'status' => 'active', 'user_type' => 'staff']);
foreach (['orders.receipt_lookup', 'orders.view', 'customers.insights', 'payments.view'] as $p) $user->givePermissionTo($p);
$token = $user->createToken('disposable-fixture')->plainTextToken;
$out = ['token' => $token, 'phone' => '+254722333444', 'orders' => []];
$customer = App\Models\Customer::create(['phone' => '0722333444', 'first_name' => 'Receipt Fixture', 'last_name' => 'Test']);
foreach (['paid', 'pending', 'partial'] as $state) {
    $order = App\Models\Order::create(['order_number' => 'XTEST-' . strtoupper($state), 'status' => 'confirmed', 'payment_status' => $state === 'paid' ? 'paid' : ($state === 'partial' ? 'partial' : 'pending'), 'currency_code' => 'KES', 'subtotal' => 1000, 'total_amount' => 1000, 'customer_id' => $customer->id, 'customer_phone' => '0722333444', 'created_by' => $user->id]);
    $order->forceFill(['created_at' => '2020-01-01'])->save();
    $payment = $order->payments()->create(['payment_number' => 'PAY-XTEST-' . strtoupper($state), 'provider_transaction_id' => 'TX-XTEST-' . strtoupper($state), 'payment_method' => 'mpesa_manual', 'currency_code' => 'KES', 'amount' => $state === 'partial' ? 300 : 1000, 'status' => 'paid', 'requires_approval' => true, 'approval_status' => $state === 'pending' ? 'pending_review' : 'approved', 'approved_by' => $state === 'pending' ? null : $user->id, 'approved_at' => $state === 'pending' ? null : now()]);
    $out['orders'][$state] = ['id' => $order->id, 'number' => $order->order_number, 'payment_id' => $payment->id, 'receipt' => $payment->payment_number];
}
echo json_encode($out, JSON_THROW_ON_ERROR), "\n";
