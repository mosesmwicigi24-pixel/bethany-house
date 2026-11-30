<?php

namespace Tests\Feature;

use App\Console\Commands\GenerateOpenApi;
use Tests\TestCase;

/** The contract consumed by mobile clients must keep the two price choices explicit. */
class VariantPriceOpenApiContractTest extends TestCase
{
    public function test_variant_update_describes_override_reset_and_approval_state(): void
    {
        $spec = app(GenerateOpenApi::class)->build();
        $operation = $spec['paths']['/api/v1/admin/products/{productId}/variants/{variantId}']['put'];
        $body = $operation['requestBody']['content']['application/json']['schema'];
        $choices = $body['properties']['price_override']['oneOf'];

        $this->assertSame('custom', $choices[0]['properties']['mode']['const']);
        $this->assertContains('kes_price', $choices[0]['required']);
        $this->assertSame('inherit', $choices[1]['properties']['mode']['const']);
        $this->assertContains('mode', $choices[1]['required']);
        $this->assertSame('boolean', $choices[0]['properties']['clear_sale']['type']);

        $response = $operation['responses']['200']['content']['application/json']['schema'];
        $this->assertSame(['inherit', 'custom'], $response['properties']['variant']['properties']['price_override_mode']['enum']);
        $statuses = $response['properties']['proposals']['items']['properties']['status']['enum'];
        $this->assertContains('pending', $statuses);
        $this->assertContains('applied', $statuses);
        $this->assertArrayHasKey('409', $operation['responses']);
        $this->assertArrayHasKey('422', $operation['responses']);

        $read = $spec['paths']['/api/v1/admin/products/{id}']['get'];
        $readSchema = $read['responses']['200']['content']['application/json']['schema'];
        $variantSchema = $readSchema['properties']['product']['properties']['variants']['items'];
        $this->assertSame(['inherit', 'custom'], $variantSchema['properties']['price_override_mode']['enum']);
    }
}
