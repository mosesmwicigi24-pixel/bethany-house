<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration {
    public function up(): void
    {
        Schema::table('managed_device_challenges', function (Blueprint $table) {
            $table->index(['user_id', 'expires_at'], 'managed_device_challenges_quota_idx');
        });
    }

    public function down(): void
    {
        Schema::table('managed_device_challenges', function (Blueprint $table) {
            $table->dropIndex('managed_device_challenges_quota_idx');
        });
    }
};
