<?php

namespace App\Jobs;

use Illuminate\Contracts\Queue\ShouldBeEncrypted;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use RuntimeException;
use Throwable;

class DeliverNeemaEvent implements ShouldQueue, ShouldBeEncrypted
{
    use Queueable;

    public int $tries = 9;

    public int $timeout = 12;

    public function __construct(public array $event) {}

    public function backoff(): array
    {
        return [15, 60, 300, 900, 1800, 3600, 3600, 7200];
    }

    public function handle(): void
    {
        $secret = (string) config('services.neema.events_secret');
        $base = rtrim((string) config('services.neema.url'), '/');
        if ($secret === '' || $base === '') {
            throw new RuntimeException('Neema event delivery is not configured.');
        }

        $body = json_encode($this->event, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        $response = Http::timeout(4)
            ->withoutRedirecting()
            ->withHeaders(['X-Hub-Events-Signature' => 'sha256=' . hash_hmac('sha256', $body, $secret)])
            ->withBody($body, 'application/json')
            ->post($base . '/api/hub/events');

        if (!$response->successful()) {
            throw new RuntimeException('Neema event delivery returned HTTP ' . $response->status());
        }
    }

    public function failed(?Throwable $error): void
    {
        Log::error('Neema event delivery exhausted its retries', [
            'event_id' => $this->event['id'] ?? null,
            'event_type' => $this->event['type'] ?? null,
            'error_type' => $error ? get_class($error) : null,
        ]);
    }
}
