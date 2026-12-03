<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

// Internal, disabled-by-default enrollment experiment; no routes or login hook.
return new class extends Migration {
    public function up(): void
    {
        Schema::create('managed_device_enrollment_approvals', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->uuid('machine_id');
            $table->boolean('existing_machine');
            $table->text('public_key_pem');
            $table->string('key_fingerprint', 64);
            $table->foreignId('approver_id')->constrained('users')->restrictOnDelete();
            // Preserve the approval record when a session ends; null means it
            // is unusable, not that its original actor approved indefinitely.
            $table->foreignId('approver_token_id')->nullable()->constrained('personal_access_tokens')->nullOnDelete();
            $table->foreignId('target_user_id')->constrained('users')->restrictOnDelete();
            $table->string('nonce', 43);
            $table->string('issuer_key_id', 64);
            $table->timestampTz('issued_at');
            $table->timestampTz('expires_at');
            $table->timestampTz('cancelled_at')->nullable();
            $table->timestampTz('consumed_at')->nullable();
            $table->foreignId('confirmation_token_id')->nullable()->constrained('personal_access_tokens')->nullOnDelete();
            $table->timestampsTz();
            $table->index(['target_user_id', 'expires_at']);
        });
        // PostgreSQL and SQLite support this partial index. It protects against
        // duplicate active links even when two workers confirm concurrently.
        DB::statement('CREATE UNIQUE INDEX managed_machine_accounts_active_unique ON managed_machine_accounts (machine_id, user_id) WHERE revoked_at IS NULL');
    }

    public function down(): void
    {
        DB::statement('DROP INDEX IF EXISTS managed_machine_accounts_active_unique');
        Schema::dropIfExists('managed_device_enrollment_approvals');
    }
};
