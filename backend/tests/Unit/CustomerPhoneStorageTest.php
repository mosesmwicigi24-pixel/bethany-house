<?php

namespace Tests\Unit;

use App\Models\Customer;
use App\Models\Order;
use PHPUnit\Framework\Attributes\DataProvider;
use Tests\TestCase;

class CustomerPhoneStorageTest extends TestCase
{
    public static function phoneFormats(): array
    {
        return [
            'Kenyan national' => ['0723 456 789', '+254723456789'],
            'Kenyan international without plus' => ['254723456789', '+254723456789'],
            'Ugandan' => ['+256 723 456 789', '+256723456789'],
            'international dialling prefix' => ['0044 7401 182700', '+447401182700'],
            'two numbers' => ['0723456789 / 0771234567', '+254723456789 / +254771234567'],
            'legacy note' => ['Ask at the till', 'Ask at the till'],
            'absent' => [null, null],
        ];
    }

    #[DataProvider('phoneFormats')]
    public function test_customer_and_order_store_the_same_phone_format(?string $input, ?string $expected): void
    {
        $customer = new Customer(['phone' => $input]);
        $order = new Order(['customer_phone' => $input]);

        $this->assertSame($expected, $customer->getAttributes()['phone']);
        $this->assertSame($expected, $order->getAttributes()['customer_phone']);
    }
}
