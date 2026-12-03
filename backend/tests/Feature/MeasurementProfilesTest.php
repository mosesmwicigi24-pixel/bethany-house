<?php

namespace Tests\Feature;

use App\Models\Product;
use App\Models\User;
use App\Support\MeasurementProfiles;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Laravel\Sanctum\Sanctum;
use Spatie\Permission\Models\Permission;
use Spatie\Permission\PermissionRegistrar;
use Tests\TestCase;

class MeasurementProfilesTest extends TestCase
{
    use RefreshDatabase;

    private function actor(bool $edit = true): void
    {
        $user = User::factory()->create();
        $permissions = $edit ? ['products.view', 'products.edit', 'products.publish', 'products.edit_any'] : ['products.view'];
        foreach ($permissions as $permission) {
            $user->givePermissionTo(Permission::findOrCreate($permission, 'sanctum'));
        }
        app(PermissionRegistrar::class)->forgetCachedPermissions();
        Sanctum::actingAs($user);
    }

    private function saveSheet(Product $product, string $profile, array $fields, string $version)
    {
        return $this->putJson("/api/v1/admin/products/{$product->id}/measurement-profiles/{$profile}", [
            'fields' => $fields, 'expected_version' => $version,
        ]);
    }

    public function test_separate_sheets_conflicts_and_legacy_product_updates(): void
    {
        $this->actor();
        $product = Product::factory()->create();
        $legacy = [['name' => 'Original', 'unit' => 'in', 'required' => true]];
        $product->measurements = $legacy;
        $product->save();
        $emptyVersion = MeasurementProfiles::version(null);
        $men = [['name' => 'Chest', 'unit' => 'in', 'required' => true]];
        $ladies = [['name' => 'Bust', 'unit' => 'in', 'required' => true]];

        $this->saveSheet($product, 'men', $men, $emptyVersion)->assertOk();
        // Both editors started at null: saving the other sheet must not conflict or overwrite.
        $this->saveSheet($product, 'ladies', $ladies, $emptyVersion)->assertOk();
        $this->saveSheet($product, 'men', [], $emptyVersion)->assertStatus(409);
        $this->assertSame(['men' => $men, 'ladies' => $ladies], $product->fresh()->measurement_profiles);
        $this->assertSame($legacy, $product->fresh()->measurements);

        // Explicitly empty is configured and distinct from null.
        $this->saveSheet($product, 'men', [], MeasurementProfiles::version($men))->assertOk();
        $this->assertSame([], $product->fresh()->measurement_profiles['men']);
        $this->assertNotSame(MeasurementProfiles::version(null), MeasurementProfiles::version([]));

        $this->putJson("/api/v1/admin/products/{$product->id}", ['measurements' => $legacy])->assertSuccessful();
        $this->assertSame(['men' => [], 'ladies' => $ladies], $product->fresh()->measurement_profiles);
    }

    public function test_validation_and_permission_prevent_changes(): void
    {
        $product = Product::factory()->create();
        $v = MeasurementProfiles::version(null);
        $this->actor();
        $this->saveSheet($product, 'men', [
            ['name' => 'Chest', 'unit' => 'in', 'required' => true],
            ['name' => ' chest ', 'unit' => 'in', 'required' => false],
        ], $v)->assertUnprocessable();
        $this->saveSheet($product, 'men', [['name' => 'Gen-der', 'unit' => 'in', 'required' => true]], $v)->assertUnprocessable();
        $this->actor(false);
        $this->saveSheet($product, 'men', [], $v)->assertForbidden();
        $this->assertNull($product->fresh()->measurement_profiles);
    }
}
