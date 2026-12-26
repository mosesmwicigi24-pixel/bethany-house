<?php

return [

    /*
    |--------------------------------------------------------------------------
    | Third Party Services
    |--------------------------------------------------------------------------
    |
    | This file is for storing the credentials for third party services such
    | as Mailgun, Postmark, AWS and more. This file provides the de facto
    | location for this type of information, allowing packages to have
    | a conventional file to locate the various service credentials.
    |
    */

    'postmark' => [
        'key' => env('POSTMARK_API_KEY'),
    ],

    'resend' => [
        'key' => env('RESEND_API_KEY'),
    ],

    'ses' => [
        'key' => env('AWS_ACCESS_KEY_ID'),
        'secret' => env('AWS_SECRET_ACCESS_KEY'),
        'region' => env('AWS_DEFAULT_REGION', 'us-east-1'),
    ],

    'slack' => [
        'notifications' => [
            'bot_user_oauth_token' => env('SLACK_BOT_USER_OAUTH_TOKEN'),
            'channel' => env('SLACK_BOT_USER_DEFAULT_CHANNEL'),
        ],
    ],


    'whatsapp' => [
        'token'               => env('WABA_TOKEN'),
        'phone_number_id'     => env('WABA_PHONE_NUMBER_ID'),
        // WhatsApp Business Account id — required only to create/manage message
        // templates (WhatsApp Manager → Account tools → shows the ID). Sending
        // works without it. See `php artisan whatsapp:otp-template`.
        'business_account_id' => env('WABA_ID'),
        'api_version'         => env('WABA_API_VERSION', 'v19.0'),
        // Approved AUTHENTICATION template used for passwordless order lookup.
        'otp_template'        => env('WABA_OTP_TEMPLATE', 'order_lookup_code'),
        'otp_template_lang'   => env('WABA_OTP_TEMPLATE_LANG', 'en'),
        // Approved MARKETING template for automated reorder reminders.
        // Created by `php artisan whatsapp:reorder-template`.
        'reorder_template'      => env('WABA_REORDER_TEMPLATE', 'reorder_reminder'),
        'reorder_template_lang' => env('WABA_REORDER_TEMPLATE_LANG', 'en'),
    ],


    // Automated replenishment pings (replenishment:send-pings). Sending
    // marketing messages is a conscious opt-in: the daily schedule no-ops
    // until REPLENISHMENT_PINGS_ENABLED=true is set in the environment.
    'replenishment' => [
        'pings_enabled' => env('REPLENISHMENT_PINGS_ENABLED', false),
    ],


    // Flutterwave. `secret_hash` is the "Secret hash" set on the Flutterwave
    // dashboard (Settings → Webhooks); it comes back in the `verif-hash`
    // header of every webhook. Unset ⇒ the webhook refuses everything.
    'flutterwave' => [
        'secret_key'   => env('FLUTTERWAVE_SECRET_KEY'),
        'secret_hash'  => env('FLUTTERWAVE_SECRET_HASH'),
        'redirect_url' => env('FLUTTERWAVE_REDIRECT_URL'),
    ],

    // Optional shared secret the storefront sends as X-Storefront-Key on the
    // Neema lead/shipping endpoints. Unset ⇒ those endpoints are open (§6).
    'storefront' => [
        'key' => env('HUB_STOREFRONT_KEY'),
    ],

    // Neema (the WhatsApp/Meta AI agent) — we pull its per-person × per-channel
    // message rollup to show cross-channel customer engagement. Both must be set
    // for the nightly channels:sync-touchpoints pull to run; unset ⇒ it no-ops.
    'neema' => [
        'url'           => env('NEEMA_API_URL', 'https://neema.bethanyhouse.co.ke'),
        'analytics_key' => env('NEEMA_ANALYTICS_KEY'),
        'directory_key' => env('NEEMA_CUSTOMER_DIRECTORY_KEY'),
        'contact_sync_key' => env('NEEMA_CONTACT_SYNC_KEY'),
        // Order-lifecycle events → POST {url}/api/hub/events, HMAC-signed.
        // Unset ⇒ no events are emitted (the emitter is inert).
        'events_secret' => env('NEEMA_EVENTS_SECRET'),
    ],

    'storefront' => [
        'url' => env('STOREFRONT_URL', 'https://bethanyhouse.co.ke'),
        // Catalogue-changed ping → POST {url}/api/revalidate, HMAC-signed.
        // Must match the storefront's STOREFRONT_REVALIDATE_SECRET.
        // Unset ⇒ no ping is sent (the revalidator is inert) and the storefront
        // falls back to its own 300s ISR window.
        'revalidate_secret' => env('STOREFRONT_REVALIDATE_SECRET'),
    ],

];
