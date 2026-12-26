<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('neema_directory_contacts', function (Blueprint $table) {
            $table->string('source_key', 80);
            $table->uuid('person_id')->nullable();
            $table->string('phone', 16);
            $table->string('name', 200)->nullable();
            $table->json('channels');
            $table->timestampTz('first_seen')->nullable();
            $table->timestampTz('last_seen')->nullable();
            $table->primary(['source_key', 'phone']);
            $table->index('phone');
        });
        Schema::create('neema_directory_sync_state', function (Blueprint $table) {
            $table->unsignedSmallInteger('id')->primary();
            $table->timestampTz('snapshot_at');
            $table->timestampTz('synced_at');
            $table->unsignedInteger('contact_count');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('neema_directory_sync_state');
        Schema::dropIfExists('neema_directory_contacts');
    }
};
