<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;
use Illuminate\Routing\Route;
use Illuminate\Support\Facades\Route as Router;
use Illuminate\Support\Str;

/**
 * Writes the OpenAPI 3.1 contract for /api from the registered routes
 * (native apps programme, Step 2).
 *
 * Every API route becomes an operation with its method, path parameters,
 * security (bearer when auth:sanctum guards it), and the gates the route's
 * middleware declares as vendor extensions: x-permissions, x-roles,
 * x-step-up, x-staff-only, x-throttle. Response bodies are not introspected
 * (controllers answer with ad-hoc JSON, no Resources); each operation refers
 * to the shared error shapes, and a small set of operations the native
 * clients depend on day one (sign-in, session, push registration) carries a
 * hand-written schema in OPERATIONS below. The generated file is the source
 * for the Swift and Kotlin client models; CI runs `--check` so the committed
 * file never drifts from the routes.
 *
 *   php artisan openapi:generate            # write docs/api/openapi.json
 *   php artisan openapi:generate --check    # exit 1 when the file is stale
 */
class GenerateOpenApi extends Command
{
    protected $signature = 'openapi:generate {--check : Fail when the committed file differs from the routes} {--out= : Output path (default docs/api/openapi.json at the repository root)}';

    protected $description = 'Generate the OpenAPI 3.1 contract for the API from the registered routes';

    public function handle(): int
    {
        $spec = $this->build();
        // JSON, not YAML: PHP turns the "200" response keys into integers and a
        // YAML dump would write them unquoted, which OpenAPI tooling rejects.
        $yaml = json_encode($spec, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";

        $out = $this->option('out') ?: base_path('../docs/api/openapi.json');

        if ($this->option('check')) {
            $current = is_file($out) ? file_get_contents($out) : null;
            if ($current === $yaml) {
                $this->info('openapi.json is current (' . count($spec['paths']) . ' paths).');
                return self::SUCCESS;
            }
            $this->error('openapi.json is stale: run `php artisan openapi:generate` and commit docs/api/openapi.json.');
            return self::FAILURE;
        }

        if (!is_dir(dirname($out))) {
            mkdir(dirname($out), 0775, true);
        }
        file_put_contents($out, $yaml);
        $this->info('Wrote ' . $out . ' (' . count($spec['paths']) . ' paths).');

        return self::SUCCESS;
    }

    public function build(): array
    {
        $paths = [];

        foreach (Router::getRoutes()->getRoutes() as $route) {
            /** @var Route $route */
            $uri = $route->uri();
            if (!str_starts_with($uri, 'api/')) {
                continue;
            }
            $path = '/' . preg_replace('/\{(\w+)\?\}/', '{$1}', $uri);

            foreach ($route->methods() as $method) {
                if (in_array($method, ['HEAD', 'OPTIONS'], true)) {
                    continue;
                }
                $paths[$path][strtolower($method)] = $this->operation($route, $method, $path);
            }
        }

        ksort($paths);
        foreach ($paths as &$ops) {
            ksort($ops);
        }
        unset($ops);

        return [
            'openapi' => '3.1.0',
            'info'    => [
                'title'       => 'Bethany House Hub API',
                'version'     => 'v1',
                'description' => "The staff and storefront API behind the Hub console and the native apps.\n\n"
                    . "Conventions every client must honour:\n"
                    . "- Bearer token from `POST /api/v1/admin/auth/login` (Sanctum). Send `X-Device-Id` (16–64 chars `[A-Za-z0-9-]`) and, for polling, `X-Background-Request: 1`.\n"
                    . "- 401: signed out. 423 `reason: pin_locked`: unlock with `POST /api/v1/admin/auth/pin/unlock` then retry. 403 `code: step_up_required`: confirm identity (`/admin/auth/step-up`) then retry. 403 `code: download_approval_required`: request approval. 429: wait `retry_after_seconds`.\n"
                    . "- Money arrives as the server computed it; clients never sum, convert or round. Decimal strings are parsed as decimals, never floats.\n"
                    . "- Pagination is Laravel's `{data, current_page, last_page, per_page, total}`.\n"
                    . "- Timestamps are Africa/Nairobi wall-clock unless suffixed with a zone.",
            ],
            'servers' => [
                ['url' => 'https://hub.bethanyhouse.co.ke', 'description' => 'Production Hub'],
                ['url' => 'http://localhost:8000', 'description' => 'Local (docker-compose.dev.yml)'],
            ],
            'security' => [],
            'paths'    => $paths,
            'components' => [
                'securitySchemes' => [
                    'bearer' => ['type' => 'http', 'scheme' => 'bearer', 'description' => 'Sanctum personal access token'],
                    'neemaContactBridge' => ['type' => 'http', 'scheme' => 'bearer', 'description' => 'Dedicated service credential for verified Neema contacts'],
                ],
                'schemas'   => self::SCHEMAS,
                'responses' => self::RESPONSES,
            ],
            'tags' => $this->tags($paths),
        ];
    }

    private function operation(Route $route, string $method, string $path): array
    {
        $middleware = $route->gatherMiddleware();
        $action     = $route->getActionName();
        [$controller, $fn] = str_contains($action, '@') ? explode('@', $action, 2) : [$action, null];
        $short      = class_basename($controller);

        $op = [
            'operationId' => $this->operationId($method, $path),
            'summary'     => $fn ? Str::headline($fn) . ' (' . Str::before($short, 'Controller') . ')' : Str::headline(Str::afterLast($path, '/')),
            'tags'        => [$this->tag($path)],
        ];

        $params = [];
        preg_match_all('/\{(\w+)\}/', $path, $m);
        foreach ($m[1] as $name) {
            $params[] = ['name' => $name, 'in' => 'path', 'required' => true, 'schema' => ['type' => 'string']];
        }
        if ($params) {
            $op['parameters'] = $params;
        }

        $secured    = in_array('auth:sanctum', $middleware, true) || in_array('auth', $middleware, true);
        $perms      = [];
        $roles      = [];
        $throttles  = [];
        $stepUp     = false;
        $staffOnly  = false;
        $signed     = false;
        foreach ($middleware as $mw) {
            if (str_starts_with($mw, 'permission:')) {
                $perms = array_merge($perms, explode('|', Str::before(Str::after($mw, 'permission:'), ',')));
            } elseif (str_starts_with($mw, 'role:')) {
                $roles = array_merge($roles, explode('|', Str::before(Str::after($mw, 'role:'), ',')));
            } elseif (str_starts_with($mw, 'throttle:')) {
                $throttles[] = Str::after($mw, 'throttle:');
            } elseif ($mw === 'step.up') {
                $stepUp = true;
            } elseif ($mw === 'ensure.staff') {
                $staffOnly = true;
            } elseif (str_starts_with($mw, 'signed')) {
                $signed = true;
            }
        }

        if ($secured) {
            $op['security'] = [['bearer' => []]];
        }
        if ($perms) {
            $op['x-permissions'] = array_values(array_unique($perms));
        }
        if ($roles) {
            $op['x-roles'] = array_values(array_unique($roles));
        }
        if ($stepUp) {
            $op['x-step-up'] = true;
        }
        if ($staffOnly) {
            $op['x-staff-only'] = true;
        }
        if ($signed) {
            $op['x-signed-url'] = true;
        }
        if ($throttles) {
            $op['x-throttle'] = array_values(array_unique($throttles));
        }

        $write = in_array($method, ['POST', 'PUT', 'PATCH'], true);
        $known = self::OPERATIONS[$method . ' ' . $path] ?? null;

        if ($known) {
            $op = array_merge($op, $known);
        } elseif ($write) {
            $op['requestBody'] = ['content' => ['application/json' => ['schema' => ['type' => 'object', 'additionalProperties' => true]]]];
        }

        $responses = $known['responses'] ?? ['200' => ['description' => 'OK', 'content' => ['application/json' => ['schema' => ['type' => 'object', 'additionalProperties' => true]]]]];
        if ($secured) {
            $responses['401'] = ['$ref' => '#/components/responses/Unauthenticated'];
            $responses['423'] = ['$ref' => '#/components/responses/Locked'];
        }
        if ($perms || $roles || $stepUp || $staffOnly) {
            $responses['403'] = ['$ref' => '#/components/responses/Forbidden'];
        }
        if ($write && !isset($responses['422'])) {
            $responses['422'] = ['$ref' => '#/components/responses/ValidationError'];
        }
        if (!isset($responses['429'])) {
            $responses['429'] = ['$ref' => '#/components/responses/RateLimited'];
        }
        ksort($responses);
        $op['responses'] = $responses;

        return $op;
    }

    private function operationId(string $method, string $path): string
    {
        $p = preg_replace('/\{(\w+)\}/', 'by-$1', $path);
        $p = trim(preg_replace('#^/api/#', '', $p), '/');

        return strtolower($method) . '_' . Str::of($p)->replace(['/', '.'], '_')->replace('-', '_');
    }

    private function tag(string $path): string
    {
        $parts = array_values(array_filter(explode('/', $path)));
        // /api/v1/admin/<x>/... → x ; /api/v1/<x>/... → x ; /api/<x> → x
        $i = 1;
        if (($parts[$i] ?? '') === 'v1') {
            $i++;
        }
        if (($parts[$i] ?? '') === 'admin') {
            $i++;
        }
        $tag = $parts[$i] ?? 'root';

        return str_starts_with($tag, '{') ? 'root' : $tag;
    }

    private function tags(array $paths): array
    {
        $names = [];
        foreach ($paths as $ops) {
            foreach ($ops as $op) {
                $names[$op['tags'][0]] = true;
            }
        }
        ksort($names);

        return array_map(fn ($n) => ['name' => $n], array_keys($names));
    }

    /** Hand-written contracts for what a native client needs on day one. */
    private const OPERATIONS = [
        'PUT /api/v1/admin/neema/quotations/{key}' => [
            'description' => 'Draft, issue or revise a catalogue-priced quote tied to a verified Neema conversation.',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/NeemaQuotationWrite']]]],
            'responses' => self::NEEMA_QUOTATION_RESPONSES,
        ],
        'POST /api/v1/admin/neema/quotations/{key}/state' => [
            'description' => 'Read the bound quotation, invoice and issued receipts without changing them.',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/NeemaQuotationIdentity']]]],
            'responses' => self::NEEMA_QUOTATION_RESPONSES,
        ],
        'POST /api/v1/admin/neema/quotations/{key}/accept' => [
            'description' => 'Accept the specified revision and return its invoice. Replays return the existing invoice.',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['allOf' => [
                ['$ref' => '#/components/schemas/NeemaQuotationIdentity'],
                ['type' => 'object', 'required' => ['expected_revision'], 'properties' => [
                    'expected_revision' => ['type' => 'integer', 'minimum' => 0],
                ]],
            ]]]]],
            'responses' => self::NEEMA_QUOTATION_RESPONSES,
        ],
        'POST /api/v1/quote/{token}/accept' => [
            'description' => 'Accept a customer quotation. Neema-issued quotations require the revision shown to the customer.',
            'requestBody' => ['content' => ['application/json' => ['schema' => ['type' => 'object', 'properties' => [
                'expected_revision' => ['type' => 'integer', 'minimum' => 0],
            ]]]]],
            'responses' => [
                '200' => ['description' => 'Invoice payment link'],
                '409' => ['description' => 'The quotation revision changed or expired'],
            ],
        ],
        'PUT /api/v1/neema/contacts/{person}' => [
            'security' => [['neemaContactBridge' => []]],
            'description' => 'Link a verified Neema person to a Hub customer or return a staff review status.',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => [
                'type' => 'object',
                'required' => ['name', 'phone'],
                'properties' => [
                    'name' => ['type' => 'string', 'maxLength' => 200],
                    'phone' => ['type' => 'string', 'pattern' => '^\+[1-9][0-9]{8,14}$'],
                    'confirmation' => ['type' => ['string', 'null'], 'pattern' => '^[a-f0-9]{64}$'],
                ],
            ]]]],
            'responses' => [
                '200' => ['description' => 'Linked contact or review outcome', 'content' => ['application/json' => ['schema' => [
                    'type' => 'object',
                    'required' => ['status'],
                    'properties' => [
                        'status' => ['enum' => ['linked', 'shared_phone', 'verify_name', 'inactive_contact', 'linked_phone_changed', 'confirmation_expired']],
                        'customer_id' => ['type' => 'integer'],
                        'hub_name' => ['type' => 'string'],
                        'confirmation' => ['type' => 'string'],
                    ],
                ]]]],
                '403' => ['$ref' => '#/components/responses/Forbidden'],
                '404' => ['description' => 'Contact bridge is disabled'],
            ],
        ],
        'POST /api/v1/storefront/orders' => [
            'summary' => 'Preview or place a storefront guest order',
            'description' => 'Set preview to true to calculate a read-only quote and a token valid for five minutes. Submit the same order details and quote_token after the customer reviews the server total. A changed, expired or invalid quote returns PRICE_CHANGED before order writes. Quoted variable products require a selected variant. During rollout legacy requests omitting quote_token retain existing parent-price behavior even when no variant is selected; this may bypass variant-specific pricing. Clients should not retry an ambiguous submission with a new request ID.',
            'requestBody' => ['content' => ['application/json' => ['schema' => [
                'type' => 'object', 'additionalProperties' => true,
                'required' => ['customer', 'delivery', 'payment_method', 'items'],
                'properties' => [
                    'preview' => ['type' => 'boolean'],
                    'quote_token' => ['type' => 'string', 'description' => 'Opaque five-minute token from a preview; omit only for legacy checkout'],
                    'client_request_id' => ['type' => 'string', 'description' => 'Unique request ID for idempotent order submission'],
                    'country_code' => ['type' => 'string', 'minLength' => 2, 'maxLength' => 2],
                    'customer' => ['type' => 'object', 'additionalProperties' => true],
                    'delivery' => ['type' => 'object', 'additionalProperties' => true],
                    'payment_method' => ['type' => 'string', 'enum' => ['mpesa', 'card', 'cash_on_delivery']],
                    'items' => ['type' => 'array', 'minItems' => 1, 'maxItems' => 50, 'items' => [
                        'type' => 'object', 'additionalProperties' => true, 'required' => ['slug', 'quantity'], 'properties' => [
                            'slug' => ['type' => 'string'], 'quantity' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 500],
                            'variant_id' => ['type' => ['integer', 'null']],
                        ],
                    ]],
                ],
            ]]]],
            'responses' => [
                '200' => ['description' => 'Read-only quote, or the existing order for an idempotent retry', 'content' => ['application/json' => ['schema' => ['anyOf' => [
                    ['type' => 'object', 'required' => ['quote', 'quote_token'], 'properties' => [
                        'quote_token' => ['type' => 'string'],
                        'quote' => ['type' => 'object', 'required' => ['currency_code', 'lines', 'subtotal', 'discount_amount', 'tax_amount', 'total_amount', 'prices_include_tax', 'shipping_amount', 'shipping_fee_note', 'expires_at'], 'properties' => [
                            'currency_code' => ['type' => 'string'], 'subtotal' => ['type' => 'number'],
                            'discount_amount' => ['type' => 'number'], 'tax_amount' => ['type' => 'number'], 'total_amount' => ['type' => 'number'],
                            'prices_include_tax' => ['type' => 'boolean'], 'shipping_amount' => ['type' => 'number'],
                            'shipping_fee_note' => ['type' => ['string', 'null']], 'expires_at' => ['type' => 'string', 'format' => 'date-time'],
                            'lines' => ['type' => 'array', 'items' => ['type' => 'object', 'required' => ['product_id', 'slug', 'variant_id', 'product_name', 'variant_name', 'sku', 'quantity', 'regular_unit_price', 'effective_unit_price', 'tax_amount', 'total_price'], 'properties' => [
                                'product_id' => ['type' => 'integer'], 'slug' => ['type' => 'string'], 'variant_id' => ['type' => ['integer', 'null']],
                                'product_name' => ['type' => 'string'], 'variant_name' => ['type' => ['string', 'null']], 'sku' => ['type' => ['string', 'null']],
                                'quantity' => ['type' => 'integer'], 'regular_unit_price' => ['type' => 'number'], 'effective_unit_price' => ['type' => 'number'],
                                'tax_amount' => ['type' => 'number'], 'total_price' => ['type' => 'number'],
                            ]]],
                        ]],
                    ]],
                    ['type' => 'object', 'required' => ['order'], 'additionalProperties' => true],
                ]]]]],
                '201' => ['description' => 'Order created', 'content' => ['application/json' => ['schema' => ['type' => 'object', 'required' => ['order'], 'additionalProperties' => true]]]],
                '409' => ['description' => 'A selected measurement sheet changed. This request made no customer or order writes.', 'content' => ['application/json' => ['schema' => [
                    'type' => 'object', 'required' => ['code', 'message'], 'properties' => [
                        'code' => ['const' => 'MEASUREMENT_SHEET_CHANGED'], 'message' => ['type' => 'string'],
                    ],
                ]]]],
                '422' => ['description' => 'Validation failed, item unavailable, or the quote changed or expired', 'content' => ['application/json' => ['schema' => ['anyOf' => [
                    ['$ref' => '#/components/schemas/ValidationError'],
                    ['type' => 'object', 'required' => ['code', 'message'], 'properties' => ['code' => ['const' => 'PRICE_CHANGED'], 'message' => ['type' => 'string']]],
                    ['type' => 'object', 'required' => ['message'], 'properties' => ['message' => ['type' => 'string']]],
                ]]]]],
                '429' => ['description' => 'The separate checkout limiter allows 10 total requests and 5 order submissions per minute per IP. It returns CHECKOUT_THROTTLED before the controller runs; other 429 responses may have an uncertain outcome.',
                    'headers' => ['Retry-After' => ['description' => 'Seconds until a checkout-limiter retry', 'schema' => ['type' => 'integer']]],
                    'content' => ['application/json' => ['schema' => ['anyOf' => [
                        ['type' => 'object', 'required' => ['code', 'message', 'retry_after_seconds'], 'properties' => [
                            'code' => ['const' => 'CHECKOUT_THROTTLED'], 'message' => ['type' => 'string'], 'retry_after_seconds' => ['type' => 'integer'],
                        ]],
                        ['type' => 'object', 'additionalProperties' => true],
                    ]]]]],
            ],
        ],
        'PUT /api/v1/admin/products/{id}/measurement-profiles/{profile}' => [
            'summary' => 'Save one measurement sheet independently',
            'description' => 'profile is men or ladies. expected_version is the version last read for that sheet. An empty fields list is deliberately configured; an unconfigured sheet is null. A stale version returns 409. Existing flat product measurements remain unchanged.',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => [
                'type' => 'object', 'required' => ['fields', 'expected_version'], 'properties' => [
                    'expected_version' => ['type' => 'string', 'pattern' => '^[a-f0-9]{64}$'],
                    'fields' => ['type' => 'array', 'maxItems' => 30, 'items' => [
                        'type' => 'object', 'required' => ['name', 'required'], 'properties' => [
                            'name' => ['type' => 'string', 'maxLength' => 100],
                            'unit' => ['type' => ['string', 'null'], 'maxLength' => 30],
                            'required' => ['type' => 'boolean'],
                        ],
                    ]],
                ],
            ]]]],
            'responses' => [
                '200' => ['description' => 'Saved sheet and current versions', 'content' => ['application/json' => ['schema' => [
                    'type' => 'object', 'required' => ['profile', 'fields', 'version', 'measurement_profiles', 'measurement_profile_versions'],
                    'properties' => [
                        'profile' => ['type' => 'string', 'enum' => ['men', 'ladies']],
                        'fields' => ['type' => 'array', 'items' => ['type' => 'object']],
                        'version' => ['type' => 'string', 'pattern' => '^[a-f0-9]{64}$'],
                        'measurement_profiles' => ['type' => 'object', 'additionalProperties' => true],
                        'measurement_profile_versions' => ['type' => 'object', 'additionalProperties' => ['type' => 'string']],
                    ],
                ]]]],
                '409' => ['description' => 'This sheet changed since it was read'],
            ],
        ],
        'GET /api/v1/admin/products/{id}' => [
            'summary' => 'Get product detail including variant price modes',
            'description' => 'Each variant states whether its current selling prices inherit the product or use a custom price. Pending proposals do not change that live mode.',
            'responses' => [
                '200' => [
                    'description' => 'Product detail',
                    'content' => ['application/json' => ['schema' => [
                        'type' => 'object', 'additionalProperties' => true, 'properties' => [
                            'product' => ['type' => 'object', 'additionalProperties' => true, 'properties' => [
                                'variants' => ['type' => 'array', 'items' => [
                                    'type' => 'object', 'additionalProperties' => true, 'properties' => [
                                        'price_override_mode' => ['type' => 'string', 'enum' => ['inherit', 'custom']],
                                    ],
                                ]],
                            ]],
                        ],
                    ]]],
                ],
                '404' => ['description' => 'Product not found'],
            ],
        ],
        'PUT /api/v1/admin/products/{productId}/variants/{variantId}' => [
            'summary' => 'Update a product variant and optionally propose a variant-wide selling price',
            'description' => 'Omitting price_override leaves its selling-price mode untouched. A custom KES price derives all currencies using configured customer rates; inherit resets to the product prices. The live mode and prices remain unchanged while a proposal awaits approval. clear_sale acknowledges replacing a conflicting variant sale.',
            'requestBody' => ['content' => ['application/json' => ['schema' => [
                'type' => 'object', 'additionalProperties' => true, 'properties' => [
                    'price_override' => ['oneOf' => [
                        ['type' => 'object', 'required' => ['mode', 'kes_price'], 'properties' => [
                            'mode' => ['const' => 'custom'], 'kes_price' => ['description' => 'Positive KES amount, at most 9999999999.99. Numeric strings are accepted as well as numbers.', 'oneOf' => [
                                ['type' => 'number', 'exclusiveMinimum' => 0, 'maximum' => 9999999999.99],
                                ['type' => 'string'],
                            ]],
                            'clear_sale' => ['type' => 'boolean'],
                        ]],
                        ['type' => 'object', 'required' => ['mode'], 'properties' => ['mode' => ['const' => 'inherit']]],
                    ]],
                ],
            ]]]],
            'responses' => ['200' => ['description' => 'Variant updated; proposals indicate whether prices were applied or await approval',
                'content' => ['application/json' => ['schema' => ['type' => 'object', 'properties' => [
                    'message' => ['type' => 'string'],
                    'variant' => ['type' => 'object', 'additionalProperties' => true, 'properties' => ['price_override_mode' => ['type' => 'string', 'enum' => ['inherit', 'custom']]]],
                    'proposals' => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => true, 'properties' => [
                        'id' => ['type' => 'integer'], 'event' => ['type' => 'string'],
                        'status' => ['type' => 'string', 'enum' => ['pending', 'scheduled', 'applied', 'rejected', 'expired', 'cancelled']],
                        'direct' => ['type' => 'boolean'],
                    ]]],
                ]]]]],
                '404' => ['description' => 'Product or variant not found'],
                '409' => ['description' => 'An open proposal or changed pricing facts conflict with this request', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Error']]]],
            ],
        ],
        'POST /api/v1/admin/auth/login' => [
            'summary'     => 'Staff sign-in',
            'description' => 'Password step. Answers with a session, a 2FA challenge, or a forced 2FA setup token. Locked accounts answer 423.',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/LoginRequest']]]],
            'responses'   => [
                '200' => ['description' => 'Session, 2FA challenge, or 2FA setup required', 'content' => ['application/json' => ['schema' => ['oneOf' => [
                    ['$ref' => '#/components/schemas/SessionResponse'],
                    ['$ref' => '#/components/schemas/TwoFactorChallenge'],
                    ['$ref' => '#/components/schemas/TwoFactorSetupRequired'],
                ]]]]],
                '423' => ['$ref' => '#/components/responses/Locked'],
            ],
        ],
        'POST /api/v1/admin/auth/2fa/verify' => [
            'summary'     => 'Staff sign-in, second step',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/TwoFactorVerifyRequest']]]],
            'responses'   => ['200' => ['description' => 'Session', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/SessionResponse']]]]],
        ],
        'GET /api/v1/admin/auth/me' => [
            'summary'   => 'The signed-in person, their effective permissions and session policy',
            'responses' => ['200' => ['description' => 'Me', 'content' => ['application/json' => ['schema' => ['type' => 'object', 'required' => ['user'], 'properties' => ['user' => ['$ref' => '#/components/schemas/Me']]]]]]],
        ],
        'POST /api/v1/admin/auth/renew' => [
            'summary'     => 'Renew the session (sliding, inside the role limits)',
            'description' => 'Mints a replacement bearer token for the same session and revokes the current one. The new expiry is the token TTL from now, capped at the role\'s absolute limit counted from the original sign-in. 409 when the token is a kiosk token or has no expiry.',
            'responses'   => [
                '200' => ['description' => 'Renewed', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/RenewResponse']]]],
                '409' => ['description' => 'Not renewable', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Error']]]],
            ],
        ],
        'POST /api/v1/admin/auth/logout' => [
            'summary'   => 'Sign out (revokes the current token)',
            'responses' => ['200' => ['description' => 'Signed out', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Message']]]]],
        ],
        'POST /api/v1/admin/auth/pin/unlock' => [
            'summary'     => 'Unlock a PIN-locked session',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['type' => 'object', 'required' => ['pin'], 'properties' => ['pin' => ['type' => 'string']]]]]],
            'responses'   => ['200' => ['description' => 'Unlocked', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Message']]]]],
        ],
        'POST /api/v1/admin/push/subscribe-device' => [
            'summary'     => 'Register a native push token (APNs or FCM)',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/DeviceRegistration']]]],
            'responses'   => ['201' => ['description' => 'Registered', 'content' => ['application/json' => ['schema' => ['type' => 'object', 'properties' => ['message' => ['type' => 'string'], 'token_type' => ['type' => 'string', 'enum' => ['apns', 'fcm']]]]]]]],
        ],
        'POST /api/v1/admin/push/unsubscribe-device' => [
            'summary'     => 'Remove a native push token',
            'requestBody' => ['required' => true, 'content' => ['application/json' => ['schema' => ['type' => 'object', 'required' => ['token'], 'properties' => ['token' => ['type' => 'string']]]]]],
            'responses'   => ['200' => ['description' => 'Removed', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Message']]]]],
        ],
    ];

    private const NEEMA_QUOTATION_RESPONSES = [
        '200' => ['description' => 'Scoped Hub quotation and linked documents', 'content' => [
            'application/json' => ['schema' => ['$ref' => '#/components/schemas/NeemaQuotationState']],
        ]],
        '404' => ['description' => 'No quotation under this binding'],
        '409' => ['description' => 'Contact, draft, revision or document state prevents this operation'],
    ];

    private const SCHEMAS = [
        'NeemaQuotationIdentity' => [
            'type' => 'object',
            'required' => ['conversation_id', 'person_id', 'phone'],
            'properties' => [
                'conversation_id' => ['type' => 'string', 'format' => 'uuid'],
                'person_id' => ['type' => 'string', 'format' => 'uuid'],
                'phone' => ['type' => 'string', 'pattern' => '^\+[1-9][0-9]{8,14}$'],
            ],
        ],
        'NeemaQuotationItem' => [
            'type' => 'object',
            'required' => ['sku', 'quantity'],
            'additionalProperties' => false,
            'properties' => [
                'sku' => ['type' => 'string', 'maxLength' => 100],
                'quantity' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 10000],
            ],
        ],
        'NeemaQuotationWrite' => ['allOf' => [
            ['$ref' => '#/components/schemas/NeemaQuotationIdentity'],
            ['type' => 'object', 'required' => ['outlet_id', 'currency', 'fulfillment', 'issue', 'items'], 'properties' => [
                'expected_revision' => ['type' => ['integer', 'null'], 'minimum' => 0],
                'expected_draft_version' => ['type' => ['integer', 'null'], 'minimum' => 1],
                'outlet_id' => ['type' => 'integer', 'minimum' => 1],
                'currency' => ['type' => 'string', 'minLength' => 3, 'maxLength' => 3],
                'fulfillment' => ['enum' => ['collection', 'requires_review']],
                'issue' => ['type' => 'boolean', 'description' => 'Issuance requires collection.'],
                'items' => ['type' => 'array', 'minItems' => 1, 'maxItems' => 30,
                    'items' => ['$ref' => '#/components/schemas/NeemaQuotationItem']],
            ]],
        ]],
        'NeemaQuotationState' => [
            'type' => 'object',
            'required' => ['quotation_id', 'status', 'items', 'receipt_numbers'],
            'properties' => [
                'quotation_id' => ['type' => 'integer'],
                'quote_number' => ['type' => ['string', 'null']],
                'status' => ['type' => 'string'],
                'revision' => ['type' => ['integer', 'null']],
                'draft_version' => ['type' => ['integer', 'null']],
                'outlet_id' => ['type' => ['integer', 'null']],
                'currency' => ['type' => 'string'],
                'items' => ['type' => 'array', 'items' => ['$ref' => '#/components/schemas/NeemaQuotationItem']],
                'quote_token' => ['type' => ['string', 'null']],
                'invoice_number' => ['type' => ['string', 'null']],
                'invoice_status' => ['type' => ['string', 'null']],
                'pay_token' => ['type' => ['string', 'null']],
                'receipt_numbers' => ['type' => 'array', 'items' => ['type' => 'string']],
                'receipt_url' => ['type' => ['string', 'null'], 'format' => 'uri'],
            ],
        ],
        'Message' => ['type' => 'object', 'required' => ['message'], 'properties' => ['message' => ['type' => 'string']]],
        'Error'   => ['type' => 'object', 'required' => ['message'], 'properties' => [
            'message' => ['type' => 'string'],
            'reason'  => ['type' => 'string', 'description' => 'Machine-readable cause, when one applies'],
            'code'    => ['type' => 'string', 'description' => 'Machine-readable cause, when one applies'],
        ], 'additionalProperties' => true],
        'ValidationError' => ['type' => 'object', 'required' => ['message', 'errors'], 'properties' => [
            'message' => ['type' => 'string'],
            'errors'  => ['type' => 'object', 'additionalProperties' => ['type' => 'array', 'items' => ['type' => 'string']]],
        ]],
        'LoginRequest' => ['type' => 'object', 'required' => ['email', 'password'], 'properties' => [
            'email'       => ['type' => 'string', 'format' => 'email'],
            'password'    => ['type' => 'string'],
            'remember_me' => ['type' => 'boolean'],
        ]],
        'TwoFactorChallenge' => ['type' => 'object', 'required' => ['requires_2fa', 'user_id', 'challenge'], 'properties' => [
            'requires_2fa' => ['type' => 'boolean', 'const' => true],
            'user_id'      => ['type' => 'integer'],
            'challenge'    => ['type' => 'string', 'description' => 'One use, five minutes'],
        ]],
        'TwoFactorSetupRequired' => ['type' => 'object', 'required' => ['requires_2fa_setup', 'user_id', 'setup_token'], 'properties' => [
            'requires_2fa_setup' => ['type' => 'boolean', 'const' => true],
            'user_id'            => ['type' => 'integer'],
            'setup_token'        => ['type' => 'string'],
        ]],
        'TwoFactorVerifyRequest' => ['type' => 'object', 'required' => ['user_id', 'challenge'], 'properties' => [
            'user_id'       => ['type' => 'integer'],
            'challenge'     => ['type' => 'string'],
            'code'          => ['type' => 'string', 'description' => 'Six-digit TOTP'],
            'recovery_code' => ['type' => 'string', 'description' => 'Alternative to code; each works once'],
        ]],
        'SessionResponse' => ['type' => 'object', 'required' => ['message', 'user', 'token'], 'properties' => [
            'message' => ['type' => 'string'],
            'user'    => ['$ref' => '#/components/schemas/Me'],
            'token'   => ['type' => 'string', 'description' => 'Bearer token; store in the platform keychain'],
        ]],
        'SessionPolicy' => ['type' => 'object', 'required' => ['idle_minutes', 'absolute_minutes', 'on_idle'], 'properties' => [
            'idle_minutes'     => ['type' => 'integer'],
            'absolute_minutes' => ['type' => 'integer'],
            'on_idle'          => ['type' => 'string', 'enum' => ['sign_out', 'pin_lock']],
        ]],
        'Me' => ['type' => 'object', 'required' => ['id', 'name', 'email', 'permissions'], 'properties' => [
            'id'                   => ['type' => 'integer'],
            'name'                 => ['type' => 'string'],
            'email'                => ['type' => 'string'],
            'user_type'            => ['type' => 'string', 'enum' => ['system', 'staff', 'customer']],
            'permissions'          => ['type' => 'array', 'items' => ['type' => 'string'], 'description' => 'Effective permission slugs; money report pages already removed per FinancialVisibility'],
            'roles'                => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => true]],
            'is_owner'             => ['type' => 'boolean'],
            'money_view'           => ['type' => 'string'],
            'outlet'               => ['type' => ['object', 'null'], 'additionalProperties' => true],
            'session_policy'       => ['oneOf' => [['$ref' => '#/components/schemas/SessionPolicy'], ['type' => 'null']]],
            'terminal_pin_set'     => ['type' => 'boolean'],
            'two_factor_required'  => ['type' => 'boolean'],
            'two_factor_enabled'   => ['type' => 'boolean'],
            'recovery_codes_left'  => ['type' => ['integer', 'null']],
            'current_device'       => ['type' => ['object', 'null'], 'additionalProperties' => true],
            'discount_cap_percent' => ['type' => ['number', 'null']],
            'promotion_cap_percent'=> ['type' => ['number', 'null']],
        ], 'additionalProperties' => true],
        'RenewResponse' => ['type' => 'object', 'required' => ['token', 'expires_at'], 'properties' => [
            'message'            => ['type' => 'string'],
            'token'              => ['type' => 'string'],
            'expires_at'         => ['type' => 'string', 'format' => 'date-time'],
            'session_started_at' => ['type' => ['string', 'null'], 'format' => 'date-time'],
            'session_policy'     => ['oneOf' => [['$ref' => '#/components/schemas/SessionPolicy'], ['type' => 'null']]],
        ]],
        'DeviceRegistration' => ['type' => 'object', 'required' => ['platform', 'token'], 'properties' => [
            'platform' => ['type' => 'string', 'enum' => ['ios', 'ipados', 'macos', 'android']],
            'token'    => ['type' => 'string', 'description' => 'APNs device token (hex) or FCM registration token'],
            'model'    => ['type' => 'string', 'description' => 'Hardware model, e.g. iPhone15,2 or SM-X916B'],
        ]],
        'Paginated' => ['type' => 'object', 'properties' => [
            'data'         => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => true]],
            'current_page' => ['type' => 'integer'],
            'last_page'    => ['type' => 'integer'],
            'per_page'     => ['type' => 'integer'],
            'total'        => ['type' => 'integer'],
        ]],
        'MoneyByCurrency' => ['type' => 'object', 'description' => 'A list of rows in several currencies: KES total at each row\'s own reporting rate, native figures beside it, unconvertible ones named. Never a sum across currencies.', 'properties' => [
            'kes_total'   => ['type' => ['string', 'number']],
            'by_currency' => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => true]],
            'unconverted' => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => true]],
        ]],
    ];

    private const RESPONSES = [
        'Unauthenticated' => ['description' => 'No valid session: sign in again', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Error']]]],
        'Forbidden'       => ['description' => 'Not permitted; `code: step_up_required` asks for identity confirmation, `code: download_approval_required` for an approval', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Error']]]],
        'ValidationError' => ['description' => 'Validation failed', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/ValidationError']]]],
        'Locked'          => ['description' => '`reason: pin_locked` (unlock with the terminal PIN) or `reason: account_locked`', 'content' => ['application/json' => ['schema' => ['$ref' => '#/components/schemas/Error']]]],
        'RateLimited'     => ['description' => 'Too many requests; wait `retry_after_seconds`', 'content' => ['application/json' => ['schema' => ['type' => 'object', 'properties' => ['message' => ['type' => 'string'], 'retry_after_seconds' => ['type' => 'integer'], 'error' => ['type' => 'string']]]]]],
    ];
}
