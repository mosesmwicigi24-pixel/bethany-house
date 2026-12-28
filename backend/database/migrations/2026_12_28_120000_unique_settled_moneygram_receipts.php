<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    public function up(): void
    {
        // Existing unreferenced settlements remain intact (a NULL reference
        // cannot prove uniqueness); new approvals require the verified reference.
        DB::statement("
            CREATE UNIQUE INDEX payments_settled_moneygram_receipt_unique
            ON payments ((COALESCE(NULLIF(regexp_replace(upper(coalesce(provider_reference, '')), '[[:space:]-]', '', 'g'), ''), NULLIF(regexp_replace(upper(coalesce(provider_transaction_id, '')), '[[:space:]-]', '', 'g'), ''))))
            WHERE payment_method = 'wu_moneygram' AND (status = 'paid' OR approval_status = 'approved')
        ");
    }

    public function down(): void
    {
        DB::statement('DROP INDEX IF EXISTS payments_settled_moneygram_receipt_unique');
    }
};
