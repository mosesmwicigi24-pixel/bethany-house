<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration {
    public function up(): void
    {
        Schema::table('products', function (Blueprint $table) {
            // Existing measurements remain the legacy fallback. No existing
            // product is assigned a profile or rewritten by this migration.
            $table->json('measurement_profiles')->nullable();
        });
        Schema::table('order_items', function (Blueprint $table) {
            // A made-to-order line keeps the exact selected sheet even if its
            // product template is changed after the order was captured.
            $table->json('measurement_profile_snapshot')->nullable();
        });
    }

    public function down(): void
    {
        Schema::table('order_items', function (Blueprint $table) {
            $table->dropColumn('measurement_profile_snapshot');
        });
        Schema::table('products', function (Blueprint $table) {
            $table->dropColumn('measurement_profiles');
        });
    }
};
