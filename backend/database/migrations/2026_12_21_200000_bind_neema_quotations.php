<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('quotations', function (Blueprint $table) {
            $table->uuid('neema_key')->nullable()->unique();
            $table->uuid('neema_conversation')->nullable();
            $table->uuid('neema_person')->nullable();
            $table->foreignId('neema_customer_id')->nullable()->constrained('customers')->nullOnDelete();
            $table->string('neema_write_fingerprint', 64)->nullable();
            $table->unsignedInteger('neema_draft_version')->nullable();
        });
    }

    public function down(): void
    {
        Schema::table('quotations', function (Blueprint $table) {
            $table->dropUnique(['neema_key']);
            $table->dropConstrainedForeignId('neema_customer_id');
            $table->dropColumn(['neema_key', 'neema_conversation', 'neema_person', 'neema_write_fingerprint', 'neema_draft_version']);
        });
    }
};
