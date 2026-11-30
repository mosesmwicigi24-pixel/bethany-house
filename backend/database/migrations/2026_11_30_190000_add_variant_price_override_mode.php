<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Facades\DB;

return new class extends Migration {
    public function up(): void
    {
        Schema::table('product_variants', function (Blueprint $table) {
            // Existing variants retain the old follow-product behavior. This
            // metadata-only migration does not rewrite any selling prices.
            $table->string('price_override_mode', 12)->default('inherit');
        });
        if (DB::getDriverName() === 'pgsql') {
            DB::statement("ALTER TABLE product_variants ADD CONSTRAINT product_variants_price_override_mode_check CHECK (price_override_mode IN ('inherit', 'custom'))");
        }
    }

    public function down(): void
    {
        if (DB::getDriverName() === 'pgsql') DB::statement('ALTER TABLE product_variants DROP CONSTRAINT IF EXISTS product_variants_price_override_mode_check');
        Schema::table('product_variants', fn (Blueprint $table) => $table->dropColumn('price_override_mode'));
    }
};
