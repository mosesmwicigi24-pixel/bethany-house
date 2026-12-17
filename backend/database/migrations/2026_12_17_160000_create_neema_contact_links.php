<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('neema_contact_links', function (Blueprint $table) {
            $table->uuid('person_id')->primary();
            $table->foreignId('customer_id')->nullable()->constrained()->nullOnDelete();
            $table->string('link_method', 20);
            $table->timestampTz('linked_at');
            $table->index('customer_id');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('neema_contact_links');
    }
};
