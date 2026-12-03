<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('device_user', function (Blueprint $table) {
            // NULL is an existing link, not an unprompted new association.
            $table->string('association_status', 12)->nullable();
            $table->string('association_name', 60)->nullable();
            $table->timestamp('association_decided_at')->nullable();
        });
        // Existing NULLs remain legacy; old clients inserting after rollout
        // get pending instead of silently claiming a legacy association.
        DB::statement("ALTER TABLE device_user ALTER COLUMN association_status SET DEFAULT 'pending'");
        Schema::create('device_account_history', function (Blueprint $table) {
            $table->foreignId('user_id')->primary()->constrained('users')->cascadeOnDelete();
            $table->timestamp('first_seen_at');
        });
        Schema::create('device_sign_in_locations', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignId('user_id')->constrained('users')->cascadeOnDelete();
            // Keep the numeric token ID for scoping without retaining a token secret.
            $table->unsignedBigInteger('token_id')->index();
            $table->string('device_facts', 120);
            $table->string('status', 12)->default('pending');
            $table->decimal('latitude', 9, 6)->nullable();
            $table->decimal('longitude', 9, 6)->nullable();
            $table->decimal('accuracy_m', 12, 2)->nullable();
            $table->timestamp('captured_at')->nullable();
            $table->timestamp('recorded_at')->nullable();
            $table->timestamp('capture_expires_at');
            $table->timestamp('expires_at')->index();
            $table->timestamp('created_at');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('device_sign_in_locations');
        Schema::dropIfExists('device_account_history');
        Schema::table('device_user', function (Blueprint $table) {
            $table->dropColumn(['association_status', 'association_name', 'association_decided_at']);
        });
    }
};
