<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// Unused, additive foundation. No provisioning/approval or runtime route is
// added here; no machine or association should be inserted without those flows.
return new class extends Migration {
    public function up(): void
    {
        Schema::create('managed_machines', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->text('public_key_pem');
            $table->string('key_fingerprint', 64)->unique();
            $table->timestampTz('revoked_at')->nullable();
            $table->timestampsTz();
        });
        Schema::create('managed_machine_accounts', function (Blueprint $table) {
            $table->uuid('id')->primary(); // New association ID on re-enrollment.
            $table->foreignUuid('machine_id')->constrained('managed_machines')->restrictOnDelete();
            $table->foreignId('user_id')->constrained('users')->restrictOnDelete();
            $table->timestampTz('revoked_at')->nullable();
            $table->timestampsTz();
            $table->index(['machine_id', 'user_id', 'revoked_at']);
        });
        Schema::create('managed_device_challenges', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('machine_id')->constrained('managed_machines')->restrictOnDelete();
            $table->foreignUuid('association_id')->constrained('managed_machine_accounts')->restrictOnDelete();
            $table->foreignId('user_id')->constrained('users')->restrictOnDelete();
            $table->foreignId('token_id')->constrained('personal_access_tokens')->cascadeOnDelete();
            $table->json('challenge');
            $table->timestampTz('expires_at');
            $table->timestampTz('consumed_at')->nullable();
            $table->timestampsTz();
            $table->index('expires_at');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('managed_device_challenges');
        Schema::dropIfExists('managed_machine_accounts');
        Schema::dropIfExists('managed_machines');
    }
};
