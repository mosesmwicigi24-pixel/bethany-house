<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Validator;

/** Replace only the locally cached directory snapshot, after a complete, valid response. */
final class SyncNeemaCustomerDirectory extends Command
{
    protected $signature = 'customers:sync-neema-directory';
    protected $description = 'Synchronize saved Neema phone contacts into the Hub directory';

    public function handle(): int
    {
        $url = rtrim((string) config('services.neema.url'), '/');
        $key = (string) config('services.neema.directory_key');
        if ($url === '' || strlen($key) < 32) {
            $this->info('Neema directory not configured.');
            return self::SUCCESS;
        }

        try {
            $response = Http::withHeaders(['X-Directory-Key' => $key])
                ->acceptJson()->connectTimeout(10)->timeout(90)
                ->get($url . '/api/admin/analytics/customer-directory');
            if (!$response->successful()) {
                $this->error('Neema directory returned HTTP ' . $response->status() . '. Previous snapshot retained.');
                return self::FAILURE;
            }
            $payload = $response->json();
            if (!is_array($payload)) {
                $this->error('Invalid directory response. Previous snapshot retained.');
                return self::FAILURE;
            }
            $validator = Validator::make($payload, [
                'version' => 'required|integer|in:1',
                'generated_at' => 'required|date',
                'count' => 'required|integer|min:0',
                'contacts' => 'present|array',
            ]);
            if ($validator->fails() || (int) $payload['count'] !== count($payload['contacts'])) {
                $this->error('Incomplete or invalid directory snapshot. Previous snapshot retained.');
                return self::FAILURE;
            }
            $rows = [];
            foreach ($payload['contacts'] as $contact) {
                if (!is_array($contact) || Validator::make($contact, [
                    'source_key' => ['required', 'string', 'max:80', 'regex:/^[a-z-]+:[0-9a-f-]{36}$/D'],
                    'person_id' => 'nullable|uuid',
                    'phone' => ['required', 'regex:/^\+[1-9][0-9]{6,14}$/D'],
                    'name' => 'nullable|string|max:200',
                    'channels' => 'required|array|min:1',
                    'channels.*' => 'required|in:whatsapp,messenger,instagram,facebook,tiktok,web,chat',
                    'first_seen' => 'nullable|date',
                    'last_seen' => 'nullable|date',
                ])->fails()) {
                    $this->error('Invalid source contact. Previous snapshot retained.');
                    return self::FAILURE;
                }
                $person = isset($contact['person_id']) ? strtolower($contact['person_id']) : null;
                $rowKey = $contact['source_key'] . ':' . $contact['phone'];
                if (isset($rows[$rowKey])) {
                    $this->error('Duplicate source contact in snapshot. Previous snapshot retained.');
                    return self::FAILURE;
                }
                $rows[$rowKey] = [
                    'source_key' => $contact['source_key'],
                    'person_id' => $person,
                    'phone' => $contact['phone'],
                    'name' => $contact['name'] ?? null,
                    'channels' => json_encode(array_values(array_unique($contact['channels'])), JSON_THROW_ON_ERROR),
                    'first_seen' => $contact['first_seen'] ?? null,
                    'last_seen' => $contact['last_seen'] ?? null,
                ];
            }
            $snapshotAt = Carbon::parse($payload['generated_at']);
            if ($snapshotAt->gt(now()->addMinutes(5))) {
                $this->error('Future directory snapshot. Previous snapshot retained.');
                return self::FAILURE;
            }
            DB::transaction(function () use ($rows, $snapshotAt) {
                DB::select('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', ['neema-customer-directory']);
                $state = DB::table('neema_directory_sync_state')->where('id', 1)->first();
                if ($state && $snapshotAt->lt(Carbon::parse($state->snapshot_at))) {
                    return; // a slower, older concurrent request must not replace newer data
                }
                if ($state && $state->contact_count > 0 && $rows === []) {
                    throw new \RuntimeException('Unexpected empty source snapshot');
                }
                DB::table('neema_directory_contacts')->delete();
                foreach (array_chunk(array_values($rows), 500) as $chunk) {
                    DB::table('neema_directory_contacts')->insert($chunk);
                }
                DB::table('neema_directory_sync_state')->updateOrInsert(['id' => 1], [
                    'snapshot_at' => $snapshotAt->toIso8601String(), 'synced_at' => now()->toIso8601String(), 'contact_count' => count($rows),
                ]);
            });
            $this->info('Neema customer directory synchronized: ' . count($rows) . ' source contacts.');
            return self::SUCCESS;
        } catch (\Throwable $e) {
            // Never log the HTTP response, secret or phone values.
            $this->error('Directory synchronization failed (' . class_basename($e) . '). Previous snapshot retained.');
            return self::FAILURE;
        }
    }
}
