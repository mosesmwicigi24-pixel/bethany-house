<?php

namespace App\Support;

use App\Enums\DataScope;
use App\Models\Order;
use App\Models\User;
use App\Services\DataScopeResolver;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Facades\DB;

/** The business-wide contact directory is a read model, never a customer merge. */
final class CustomerDirectory
{
    public static function availableTo(?User $user): bool
    {
        if (!$user || !CustomerContacts::isFull(CustomerContacts::policyFor($user, 'customers.view'))) {
            return false;
        }
        foreach (['customers.view', 'customers.insights', 'orders.view', 'quotations.view'] as $permission) {
            if (!$user->can($permission) || DataScopeResolver::for($user, $permission) !== DataScope::All) {
                return false;
            }
        }
        return true;
    }

    /** Each actual phone is one row; customers without a usable phone have their own row.
     * Existing customer IDs are preserved, including multiple records sharing one phone. */
    public static function query(): Builder
    {
        $recognised = Order::withoutViewerScope()->recognised()->where('orders.status', '!=', 'deleted')->select('orders.id');
        $recognisedSql = $recognised->toSql();
        $bucket = Order::salesBucketSql('o');
        $sql = <<<SQL
WITH customer_keys AS (
    SELECT c.id, c.user_id, c.first_name, c.last_name, c.email, c.created_at, c.updated_at,
           n.phone, COALESCE(n.phone, 'customer:' || c.id) AS directory_key
    FROM customers c
    LEFT JOIN users u ON u.id = c.user_id AND u.deleted_at IS NULL
    LEFT JOIN LATERAL (
        SELECT DISTINCT phone FROM (
            SELECT normalize_phone(part) AS phone
            FROM regexp_split_to_table(concat_ws('/', c.phone, u.phone), '[/,]') part
        ) normalized WHERE phone ~ '^\\+[1-9][0-9]{6,14}$'
    ) n ON TRUE
    WHERE c.deleted_at IS NULL
), phone_claims AS (
    SELECT n.phone, COUNT(DISTINCT c.id) AS record_count,
           COUNT(DISTINCT c.id) FILTER (WHERE c.deleted_at IS NOT NULL) archived_count
    FROM customers c LEFT JOIN users u ON u.id = c.user_id AND u.deleted_at IS NULL
    CROSS JOIN LATERAL (
        SELECT DISTINCT normalize_phone(part) AS phone FROM regexp_split_to_table(concat_ws('/', c.phone, u.phone), '[/,]') part
    ) n WHERE n.phone ~ '^\\+[1-9][0-9]{6,14}$' GROUP BY n.phone
), recognised AS ({$recognisedSql}), order_rows AS (
    SELECT o.id, o.customer_id, o.user_id, o.order_number,
           NULLIF(TRIM(CONCAT_WS(' ', o.customer_first_name, o.customer_last_name)), '') AS name,
           o.customer_email AS email, o.created_at, o.updated_at,
           CASE WHEN ({$bucket}) = 'till' THEN 'walk-in'
                WHEN ({$bucket}) = 'quoted' THEN 'quotation'
                WHEN ({$bucket}) = 'web' THEN 'web'
                WHEN o.source_channel IN ('whatsapp','messenger','instagram','facebook','tiktok') THEN o.source_channel
                ELSE 'chat' END AS source,
           r.id IS NOT NULL AS purchased
    FROM orders o LEFT JOIN recognised r ON r.id = o.id
    WHERE o.status NOT IN ('voided', 'deleted')
), linked_orders AS (
    SELECT o.*, c.directory_key, c.phone
    FROM order_rows o JOIN customer_keys c ON c.id = o.customer_id
    UNION ALL
    SELECT o.*, c.directory_key, c.phone
    FROM order_rows o JOIN customer_keys c ON c.user_id = o.user_id
    WHERE o.customer_id IS NULL
), source_rows AS (
    SELECT directory_key, phone, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name,
           email, CASE WHEN user_id IS NULL THEN 'saved' ELSE 'registered' END AS source,
           created_at AS first_seen, updated_at AS last_seen, 5 AS rank,
           id AS customer_id, NULL::text AS person_id, NULL::bigint AS order_id,
           NULL::text AS order_number, FALSE AS purchased
    FROM customer_keys
    UNION ALL
    SELECT n.phone, n.phone, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.email,
           'registered', u.created_at, u.updated_at, 4, NULL, NULL, NULL, NULL, FALSE
    FROM users u CROSS JOIN LATERAL (
        SELECT DISTINCT normalize_phone(part) AS phone FROM regexp_split_to_table(u.phone, '[/,]') part
    ) n
    WHERE u.user_type = 'customer' AND u.deleted_at IS NULL AND n.phone ~ '^\\+[1-9][0-9]{6,14}$'
      AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.user_id = u.id)
    UNION ALL
    SELECT directory_key, phone, name, email, source, created_at, updated_at, 4,
           NULL, NULL, id, order_number, purchased FROM linked_orders
    UNION ALL
    SELECT n.phone, n.phone, o.name, o.email, o.source, o.created_at, o.updated_at, 4,
           NULL, NULL,
           CASE WHEN o.customer_id IS NULL AND NOT EXISTS (SELECT 1 FROM linked_orders link WHERE link.id = o.id) THEN o.id END,
           CASE WHEN o.customer_id IS NULL AND NOT EXISTS (SELECT 1 FROM linked_orders link WHERE link.id = o.id) THEN o.order_number END,
           o.purchased AND o.customer_id IS NULL AND NOT EXISTS (SELECT 1 FROM linked_orders link WHERE link.id = o.id)
    FROM order_rows o JOIN orders original ON original.id = o.id
    CROSS JOIN LATERAL (
        SELECT DISTINCT normalize_phone(part) AS phone
        FROM regexp_split_to_table(original.customer_phone, '[/,]') part
    ) n
    WHERE n.phone ~ '^\\+[1-9][0-9]{6,14}$'
      AND NOT EXISTS (SELECT 1 FROM linked_orders link WHERE link.id = o.id AND link.phone = n.phone)
    UNION ALL
    SELECT c.directory_key, c.phone, NULLIF(TRIM(CONCAT_WS(' ', q.customer_first_name, q.customer_last_name)), ''), q.customer_email,
           'quotation', q.created_at, q.updated_at, 3, NULL, NULL, NULL, NULL, FALSE
    FROM quotations q JOIN customer_keys c ON c.id = q.neema_customer_id OR (q.neema_customer_id IS NULL AND c.user_id = q.user_id)
    WHERE q.status NOT IN ('voided', 'deleted')
    UNION ALL
    SELECT n.phone, n.phone, NULLIF(TRIM(CONCAT_WS(' ', q.customer_first_name, q.customer_last_name)), ''), q.customer_email,
           'quotation', q.created_at, q.updated_at, 3, NULL, NULL, NULL, NULL, FALSE
    FROM quotations q CROSS JOIN LATERAL (SELECT normalize_phone(q.customer_phone) phone) n
    WHERE n.phone ~ '^\\+[1-9][0-9]{6,14}$' AND q.status NOT IN ('voided', 'deleted')
    UNION ALL
    SELECT n.phone, n.phone, NULLIF(TRIM(l.name), ''), l.email, 'web', l.created_at, l.updated_at, 3,
           NULL, NULL, NULL, NULL, FALSE
    FROM leads l CROSS JOIN LATERAL (SELECT normalize_phone(l.phone) phone) n
    WHERE n.phone ~ '^\\+[1-9][0-9]{6,14}$'
    UNION ALL
    SELECT n.phone, n.phone, NULLIF(TRIM(c.name), ''), NULL, channel.source, c.created_at, c.updated_at, 2,
           NULL, NULL, NULL, NULL, FALSE
    FROM interest_carts c
    CROSS JOIN LATERAL (SELECT normalize_phone(COALESCE(c.phone, '+' || c.phone_canonical)) phone) n
    CROSS JOIN LATERAL (SELECT DISTINCT source FROM (VALUES (c.channel), (c.last_channel)) channels(source) WHERE source IS NOT NULL) channel
    WHERE n.phone ~ '^\\+[1-9][0-9]{6,14}$'
    UNION ALL
    SELECT n.phone, n.phone, NULL, NULL, t.channel, COALESCE(t.first_seen,t.created_at), COALESCE(t.last_seen,t.updated_at), 1,
           NULL, NULL, NULL, NULL, FALSE
    FROM channel_touchpoints t CROSS JOIN LATERAL (SELECT normalize_phone('+' || t.phone) phone) n
    WHERE n.phone ~ '^\\+[1-9][0-9]{6,14}$'
    UNION ALL
    SELECT n.phone, n.phone, NULLIF(TRIM(n.name), ''), NULL, channel.source, n.first_seen,n.last_seen, 3,
           NULL, n.person_id::text, NULL, NULL, FALSE
    FROM neema_directory_contacts n CROSS JOIN LATERAL json_array_elements_text(n.channels) AS channel(source)
), combined AS (
    SELECT directory_key, MAX(phone) phone,
           (array_agg(name ORDER BY rank DESC, last_seen DESC NULLS LAST, name) FILTER (WHERE name IS NOT NULL))[1] AS name,
           (array_agg(email ORDER BY rank DESC, last_seen DESC NULLS LAST, email) FILTER (WHERE email IS NOT NULL AND email NOT LIKE '%@placeholder.local'))[1] AS email,
           jsonb_agg(DISTINCT source ORDER BY source) AS sources,
           MIN(first_seen) AS first_seen, MAX(last_seen) AS last_seen,
           COUNT(DISTINCT customer_id) AS customer_count,
           COUNT(DISTINCT person_id) AS neema_people,
           COALESCE(jsonb_agg(DISTINCT jsonb_build_object('id',customer_id,'name',name)) FILTER (WHERE customer_id IS NOT NULL), '[]'::jsonb) AS customer_records,
           COUNT(DISTINCT order_id) FILTER (WHERE purchased) AS purchases,
           (array_agg(order_id ORDER BY first_seen DESC NULLS LAST, order_id DESC) FILTER (WHERE purchased AND order_id IS NOT NULL))[1] AS last_order_id,
           (array_agg(order_number ORDER BY first_seen DESC NULLS LAST, order_id DESC) FILTER (WHERE purchased AND order_id IS NOT NULL))[1] AS last_order_number,
           MAX(first_seen) FILTER (WHERE purchased AND order_id IS NOT NULL) AS last_purchase_at
    FROM source_rows GROUP BY directory_key
)
SELECT combined.*, (customer_count > 1 OR neema_people > 1 OR COALESCE(phone_claims.record_count,0) > 1) AS shared_phone,
       COALESCE(phone_claims.archived_count,0) > 0 AS archived_phone
FROM combined LEFT JOIN phone_claims ON phone_claims.phone = combined.phone
SQL;
        return DB::query()->fromRaw("({$sql}) AS directory", $recognised->getBindings());
    }
}
