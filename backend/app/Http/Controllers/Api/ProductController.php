<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\Product;
use App\Models\ProductVariant;
use App\Models\ProductImage;
use App\Models\ProductPrice;
use App\Models\ProductSeo;
use App\Models\ProductTranslation;
use App\Services\TaxCalculationService;
use App\Services\ActivityLogService;
use App\Services\ImageService;
use App\Jobs\ConvertProductVideo;
use App\Services\ProductVideoService;
use App\Support\CostVisibility;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;
use App\Support\ServerError;

class ProductController extends Controller
{
    /**
     * Optional catalogue facts used by every sales channel. Existing clients
     * may omit this field when updating a product.
     */
    private function catalogMetadataRules(?int $productId = null): array
    {
        $reference = ['required', 'integer', 'exists:products,id', 'distinct'];
        if ($productId !== null) {
            $reference[] = Rule::notIn([$productId]);
        }

        return [
            'aliases' => 'sometimes|nullable|array|max:100',
            'aliases.*' => 'string|max:150|distinct',
            'catalog_metadata' => 'sometimes|nullable|array:family_key,family_name,family_aliases,selling_unit,units_per_sale,included_items,related_products',
            'catalog_metadata.family_key' => 'nullable|string|max:100',
            'catalog_metadata.family_name' => 'nullable|string|max:150',
            'catalog_metadata.family_aliases' => 'nullable|array|max:30',
            'catalog_metadata.family_aliases.*' => 'string|max:150|distinct',
            'catalog_metadata.selling_unit' => 'nullable|string|max:50',
            'catalog_metadata.units_per_sale' => 'nullable|integer|min:1|max:1000000',
            'catalog_metadata.included_items' => 'nullable|array|max:30',
            'catalog_metadata.included_items.*' => 'array:product_id,quantity',
            'catalog_metadata.included_items.*.product_id' => $reference,
            'catalog_metadata.included_items.*.quantity' => 'required|integer|min:1|max:1000000',
            'catalog_metadata.related_products' => 'nullable|array|max:30',
            'catalog_metadata.related_products.*' => 'array:product_id,relationship',
            'catalog_metadata.related_products.*.product_id' => $reference,
            'catalog_metadata.related_products.*.relationship' => 'required|in:companion,alternative,upgrade',
        ];
    }

    // =========================================================================
    // PUBLIC ENDPOINTS
    // =========================================================================

    /**
     * Token-AND full-catalog matcher shared by index(?search=) and search().
     *
     * Every whitespace token must match at least one of: translated name,
     * description, short_description, sku, or the aliases JSON (synonyms +
     * Swahili terms + common misspellings seeded per product). Multi-word
     * queries like "clergy robe" or "children bible" match products whose
     * words are split across fields — the old single-phrase ILIKE could not.
     *
     * The whole match lives in ONE grouped where so the base constraints
     * (published(), category) keep applying — the previous top-level
     * ->orWhere('sku') let draft/archived products leak into public results
     * on a SKU hit.
     */
    private function applyCatalogSearch($query, string $search, string $lang): void
    {
        $tokens = array_filter(preg_split('/\s+/', trim($search)) ?: []);
        if (!$tokens) {
            return;
        }

        $query->where(function ($outer) use ($tokens, $lang) {
            foreach ($tokens as $token) {
                $outer->where(function ($q) use ($token, $lang) {
                    $q->whereHas('translations', function ($t) use ($token, $lang) {
                        $t->where('language_code', $lang)
                          ->where(function ($tq) use ($token) {
                              $tq->where('name', 'ILIKE', "%{$token}%")
                                 ->orWhere('description', 'ILIKE', "%{$token}%")
                                 ->orWhere('short_description', 'ILIKE', "%{$token}%");
                          });
                    })
                    ->orWhere('sku', 'ILIKE', "%{$token}%")
                    ->orWhereRaw("COALESCE(aliases::text, '') ILIKE ?", ["%{$token}%"]);
                });
            }
        });
    }

    /**
     * GET /api/v1/products  - storefront product listing
     */
    public function index(Request $request)
    {
        $lang     = $request->get('lang', 'en');
        $currency = $request->get('currency', 'KES');
        $perPage  = min((int) $request->get('per_page', 24), 100);

        $query = Product::with(['category', 'images', 'translations', 'prices'])
            ->published();

        if ($request->filled('category_id')) {
            $query->where('category_id', $request->category_id);
        }

        if ($request->filled('search')) {
            $this->applyCatalogSearch($query, $request->search, $lang);
        }

        match ($request->get('sort', 'newest')) {
            'name'     => $query->orderBy('sort_order'),
            'featured' => $query->orderBy('is_featured', 'desc'),
            default    => $query->orderBy('published_at', 'desc'),
        };

        $products = $query->paginate($perPage);
        // Expose availability to storefront/API consumers (Neema WhatsApp agent)
        // so an out-of-stock item is never quoted. `aliases` serialises via the
        // model cast automatically.
        $products->getCollection()->each->append(['in_stock', 'available_qty']);
        $products->getCollection()->each->append('measurement_profile_versions');
        $this->preparePublicProductPrices($products->getCollection(), $request);
        // Overlay any active promotion's discounted sale_price (DISPLAY) — the
        // same PromotionService that checkout CHARGES from, so shelf == charge.
        (new \App\Services\PromotionService())->overlayCollection($products->getCollection());

        return response()->json($products);
    }

    /**
     * GET /api/v1/products/{slug}  - single public product
     */
    public function show(Request $request, $slug)
    {
        $with = [
            'category', 'translations', 'prices',
            'variants.prices', 'variants.images',
            'images', 'seo', 'reviews',
        ];
        $product = Product::with($with)->where('slug', $slug)->published()->first();

        // Renamed slug? The 2026_30_07 cleanup left redirect rows so old URLs,
        // bookmarks and Neema/WhatsApp references keep resolving.
        if (!$product) {
            $redirectId = DB::table('product_slug_redirects')->where('old_slug', $slug)->value('product_id');
            abort_if(!$redirectId, 404);
            $product = Product::with($with)->where('id', $redirectId)->published()->firstOrFail();

            $this->preparePublicVariantPrices($product, $product->variants, $request);
            $this->preparePublicProductPrices([$product], $request);
            (new \App\Services\PromotionService())->overlayProduct($product);
            $payload = $this->formatPublic($product);
            $payload['redirected_from'] = $slug; // clients may 301 to $payload['slug']
            return response()->json(['product' => $payload]);
        }

        $this->preparePublicVariantPrices($product, $product->variants, $request);
        $this->preparePublicProductPrices([$product], $request);
        (new \App\Services\PromotionService())->overlayProduct($product);
        return response()->json(['product' => $this->formatPublic($product)]);
    }

    public function featured(Request $request)
    {
        $products = Product::with(['images', 'translations', 'prices'])
            ->published()->featured()
            ->limit(12)->get();

        $products->each->append('measurement_profile_versions');

        return response()->json(['data' => $products]);
    }

    public function newArrivals(Request $request)
    {
        $products = Product::with(['images', 'translations', 'prices'])
            ->published()
            ->orderBy('published_at', 'desc')
            ->limit(12)->get();

        $products->each->append('measurement_profile_versions');

        return response()->json(['data' => $products]);
    }

    public function search(Request $request)
    {
        $request->validate(['q' => 'required|string|min:2']);
        $lang = $request->get('lang', 'en');

        $query = Product::with(['images', 'translations'])->published();
        $this->applyCatalogSearch($query, $request->q, $lang);
        $products = $query->limit(20)->get();

        $products->each->append('measurement_profile_versions');

        return response()->json(['data' => $products]);
    }

    public function variants(Request $request, $id)
    {
        $product  = Product::findOrFail($id);
        $variants = $product->variants()->with(['prices', 'images'])->where('is_active', true)->get();
        $this->preparePublicVariantPrices($product, $variants, $request);
        // Overlay the parent's active promotion onto variant sale_prices (display).
        (new \App\Services\PromotionService())->overlayVariants($product, $variants);
        return response()->json(['data' => $variants]);
    }

    /** Project missing parent prices for public display using checkout's stored rows. */
    private function preparePublicProductPrices(iterable $products, Request $request): void
    {
        $codes = DB::table('currencies')->where('is_active', true)->pluck('code')
            ->map(fn ($code) => strtoupper((string) $code))->all();
        $asked = $request->query('currency');
        if (is_string($asked) && preg_match('/^[A-Za-z]{3}$/', $asked)) $codes[] = strtoupper($asked);

        foreach ($products as $product) {
            // The product relation includes variant rows. Only its own stored
            // rows are valid sources for a product-level checkout quote.
            $stored = $product->prices->whereNull('product_variant_id');
            foreach (array_unique($codes) as $currency) {
                if ($stored->contains(fn ($row) => strtoupper((string) $row->currency_code) === $currency
                    && (float) $row->regular_price > 0)) continue;
                $resolved = \App\Services\CurrencyPricing::priceIn($stored, $currency);
                if ($resolved === null) continue;
                $prices = $product->prices->reject(fn ($row) => $row->product_variant_id === null
                    && strtoupper((string) $row->currency_code) === $currency);
                $row = new ProductPrice();
                $row->forceFill(['product_id' => $product->id, 'product_variant_id' => null,
                    'currency_code' => $currency, 'regular_price' => $resolved['regular_price'],
                    'sale_price' => $resolved['sale_price'], 'sale_start_date' => null, 'sale_end_date' => null]);
                if ($resolved['regular_price'] > 0 && $resolved['sale_price'] !== null && $resolved['effective_price'] === 0.0) {
                    $row->markResolvedZeroEffectivePrice();
                }
                $row->setAttribute('id', null);
                $row->setAttribute('is_computed', true);
                $row->setAttribute('price_origin', 'converted');
                $prices->push($row);
                $product->setRelation('prices', $prices);
            }
            // The public list historically includes both types in this
            // relation. Keep both, but put parent rows first so clients that
            // select the first row for a currency see the parent quote.
            $product->setRelation('prices', $product->prices->sortBy(
                fn ($row) => $row->product_variant_id === null ? 0 : 1
            )->values());
        }
    }

    /**
     * Public display only. Admin price rows remain real, editable DB rows.
     * Supply missing parent currencies and the requested currency using the
     * same resolver as checkout, before applying any product promotion.
     * Computed rows have no ID or cost and are never saved.
     */
    private function preparePublicVariantPrices(Product $product, iterable $variants, Request $request): void
    {
        $product->loadMissing('prices');
        $parentRows = $product->prices->whereNull('product_variant_id')
            ->filter(fn ($row) => (float) $row->regular_price > 0);
        $parentPrices = $parentRows
            ->groupBy(fn ($row) => strtoupper((string) $row->currency_code));
        $parentCodes = $parentPrices->keys();
        // Existing storefront clients do not send a currency parameter.
        // Project each active currency that the canonical resolver can price.
        $activeCodes = DB::table('currencies')->where('is_active', true)->pluck('code')
            ->map(fn ($code) => strtoupper((string) $code))->all();
        $asked = $request->query('currency');
        $asked = is_string($asked) && preg_match('/^[A-Za-z]{3}$/', $asked) ? strtoupper($asked) : null;
        foreach ($variants as $variant) {
            // Always resolve against the stored rows. A computed USD display
            // row must not become the source of a later ZAR conversion.
            $storedPrices = $variant->prices;
            $codes = array_merge($activeCodes, $variant->price_override_mode === 'inherit' ? $parentCodes->all() : []);
            if ($asked !== null) $codes[] = $asked;
            foreach (array_unique($codes) as $currency) {
                $direct = $storedPrices->first(fn ($row) => strtoupper((string) $row->currency_code) === $currency
                    && (float) $row->regular_price > 0);
                if ($direct) continue;
                $parents = $parentPrices->get($currency);
                if ($variant->price_override_mode === 'inherit' && $parents) {
                    // The loaded parent rows are exactly what the canonical
                    // resolver would inspect; avoid per-variant parent queries.
                    if ($parents->count() !== 1) continue;
                    $resolved = \App\Services\CurrencyPricing::priceIn($parents, $currency);
                } else {
                    $resolved = \App\Services\CurrencyPricing::priceIn($storedPrices, $currency, $product->id, $variant->id,
                        $variant->price_override_mode === 'inherit', $parentRows);
                }
                if ($resolved === null) continue;
                // Drop a zero placeholder for this currency so it cannot mask
                // the computed figure for clients that pick the first row.
                $prices = $variant->prices->reject(fn ($row) => strtoupper((string) $row->currency_code) === $currency)->values();
                $row = new ProductPrice();
                $row->forceFill(['product_id' => $product->id, 'product_variant_id' => $variant->id,
                    'currency_code' => $currency, 'regular_price' => $resolved['regular_price'],
                    'sale_price' => $resolved['sale_price'], 'sale_start_date' => null, 'sale_end_date' => null]);
                if ($resolved['regular_price'] > 0 && $resolved['sale_price'] !== null && $resolved['effective_price'] === 0.0) {
                    $row->markResolvedZeroEffectivePrice();
                }
                $row->setAttribute('id', null);
                $row->setAttribute('is_computed', true);
                $row->setAttribute('price_origin', $resolved['converted_from'] === null ? 'inherited' : 'converted');
                $prices->push($row);
                $variant->setRelation('prices', $prices);
            }
            // Eloquent serializes a collection with sparse numeric keys as a
            // JSON object. The public API promises a list, including when no
            // projection was necessary or a resolver could not add a row.
            $variant->setRelation('prices', $variant->prices->values());
        }
    }

    // =========================================================================
    // ADMIN ENDPOINTS
    // =========================================================================

    /**
     * GET /api/v1/admin/products  - paginated admin list
     */
    public function adminIndex(Request $request)
    {
        // Cap at 500 (was 100) so selector UIs — e.g. the production-order product
        // picker — can load the full producible catalogue in one call.
        $perPage = min((int) $request->get('per_page', 20), 500);

        $query = Product::with([
            'category:id,name_en',
            'images' => fn ($q) => $q->whereNull('product_variant_id')->where('is_primary', true)->limit(1),
            'translations' => fn ($q) => $q->where('language_code', 'en'),
            'prices' => fn ($q) => $q->whereNull('product_variant_id')->where('currency_code', 'KES'),
        ])->withCount('variants');

        if ($request->filled('status')) {
            $query->where('status', $request->status);
        }
        if ($request->filled('category_id')) {
            $query->where('category_id', $request->category_id);
        }
        if ($request->filled('product_type')) {
            $query->where('product_type', $request->product_type);
        }
        if ($request->filled('is_featured')) {
            $query->where('is_featured', filter_var($request->is_featured, FILTER_VALIDATE_BOOLEAN));
        }
        if ($request->filled('is_producible')) {
            $query->where('is_producible', filter_var($request->is_producible, FILTER_VALIDATE_BOOLEAN));
        }
        if ($request->filled('brand')) {
            $query->where('brand', $request->brand);
        }
        if ($request->filled('price_min') || $request->filled('price_max')) {
            $query->whereHas('prices', function ($q) use ($request) {
                $q->whereNull('product_variant_id')->where('currency_code', 'KES');
                if ($request->filled('price_min')) {
                    $q->where('regular_price', '>=', (float) $request->price_min);
                }
                if ($request->filled('price_max')) {
                    $q->where('regular_price', '<=', (float) $request->price_max);
                }
            });
        }
        if ($request->filled('search')) {
            $search = $request->search;
            $query->where(function ($q) use ($search) {
                $q->where('sku', 'ILIKE', "%{$search}%")
                  ->orWhere('slug', 'ILIKE', "%{$search}%")
                  ->orWhere('brand', 'ILIKE', "%{$search}%")
                  ->orWhereHas('translations', fn ($q2) =>
                      $q2->where('language_code', 'en')
                         ->where('name', 'ILIKE', "%{$search}%")
                  );
            });
        }

        match ($request->get('sort_by', 'created_at')) {
            'name'   => $query->orderBy(
                ProductTranslation::select('name')
                    ->whereColumn('product_id', 'products.id')
                    ->where('language_code', 'en')
                    ->limit(1)
            ),
            'sku'    => $query->orderBy('sku'),
            'status' => $query->orderBy('status'),
            default  => $query->orderBy('created_at', $request->get('sort_dir', 'desc')),
        };

        $products = $query->paginate($perPage);

        $stats = [
            'total'      => Product::count(),
            'active'     => Product::where('status', 'active')->count(),
            'draft'      => Product::where('status', 'draft')->count(),
            'archived'   => Product::where('status', 'archived')->count(),
            'featured'   => Product::where('is_featured', true)->count(),
            'producible' => Product::where('is_producible', true)->count(),
        ];

        // Distinct non-null brands for the filter dropdown
        $brands = Product::whereNotNull('brand')
            ->where('brand', '!=', '')
            ->distinct()
            ->orderBy('brand')
            ->pluck('brand');

        // Active categories that actually have products (for the filter dropdown)
        $categories = DB::table('categories')
            ->where('is_active', true)
            ->whereExists(function ($q) {
                $q->select(DB::raw(1))
                  ->from('products')
                  ->whereColumn('products.category_id', 'categories.id');
            })
            ->orderBy('name_en')
            ->get(['id', 'name_en']);

        return response()->json([
            'data'       => collect($products->items())->map(fn ($p) => $this->formatListItem($p)),
            'meta'       => [
                'current_page' => $products->currentPage(),
                'last_page'    => $products->lastPage(),
                'total'        => $products->total(),
                'from'         => $products->firstItem(),
                'to'           => $products->lastItem(),
            ],
            'stats'      => $stats,
            'brands'     => $brands,
            'categories' => $categories,
        ]);
    }

    /**
     * GET /admin/products/price-currencies — the active currencies a product
     * carries a price in, for the product form's price rows.
     *
     * What pricing a product needs and no more: the customer-pricing rate
     * (currencies.exchange_rate, a commercial figure the storefront already
     * shows through its prices) and how the figure is written. The REPORTING
     * rate is finance's and is not sent — it stays behind Setup › Currencies.
     */
    public function priceCurrencies(): \Illuminate\Http\JsonResponse
    {
        $rows = \Illuminate\Support\Facades\DB::table('currencies')
            ->where('is_active', true)
            ->orderBy('is_base', 'desc')
            ->orderBy('code')
            ->get()
            ->map(function ($c) {
                unset($c->reporting_rate_to_kes);

                return $c;
            });

        return response()->json(['data' => $rows]);
    }

    /**
     * GET /api/v1/admin/products/{id}  - full product detail
     *
     * Phase 2: includes tax_rate_ids and tax_rates in response.
     */
    public function adminShow($id)
    {
        $product = Product::with([
            'category:id,name_en,slug,icon,color',
            'translations',
            'prices',
            'variants.prices',
            'variants.images',
            'images' => fn ($q) => $q->whereNull('product_variant_id')->orderBy('sort_order'),
            'seo',
        ])->findOrFail($id);

        $detail = $this->formatDetail($product);
        // The editor needs the existing explicit template before a product is saved.
        $detail['production_stage_ids'] = $product->production_stage_ids ?? [];

        // Phase 2 - attach tax rate assignments
        $detail['tax_rate_ids'] = DB::table('product_tax_rates')
            ->where('product_id', $id)
            ->pluck('tax_rate_id')
            ->toArray();

        $detail['tax_rates'] = DB::table('product_tax_rates as ptr')
            ->join('tax_rates as tr', 'ptr.tax_rate_id', '=', 'tr.id')
            ->where('ptr.product_id', $id)
            ->select('tr.id', 'tr.name', 'tr.rate', 'tr.code', 'tr.tax_type', 'tr.is_default', 'tr.is_active')
            ->get()
            ->toArray();

        // cost_price rides on every price row; products.view reaches outlet
        // managers, products.view_cost does not.
        return response()->json(['product' => CostVisibility::forViewer($detail, request()->user())]);
    }

    /** Save exactly one sheet without replacing the other or legacy fields. */
    public function updateMeasurementProfile(Request $request, $id, string $profile)
    {
        $validated = $request->validate([
            'fields' => 'present|array|max:30',
            'fields.*' => 'required|array:name,unit,required',
            'fields.*.name' => 'required|string|max:100',
            'fields.*.unit' => 'nullable|string|max:30',
            'fields.*.required' => 'required|boolean',
            'expected_version' => 'required|string|regex:/^[a-f0-9]{64}$/',
        ]);
        if (!array_is_list($validated['fields'])) {
            throw \Illuminate\Validation\ValidationException::withMessages(['fields' => 'Measurements must be a list.']);
        }
        $fields = [];
        $seen = [];
        foreach ($validated['fields'] as $field) {
            $name = trim($field['name']);
            $key = mb_strtolower($name);
            if ($name === '' || isset($seen[$key])) {
                throw \Illuminate\Validation\ValidationException::withMessages(['fields' => 'Each measurement needs a unique name.']);
            }
            if (\App\Support\MeasurementProfiles::reservedName($name)) {
                throw \Illuminate\Validation\ValidationException::withMessages(['fields' => 'Gender is reserved for the selected measurement sheet.']);
            }
            $seen[$key] = true;
            $unit = trim((string) ($field['unit'] ?? ''));
            $fields[] = ['name' => $name, 'unit' => $unit === '' ? null : $unit, 'required' => (bool) $field['required']];
        }

        return DB::transaction(function () use ($id, $profile, $validated, $fields) {
            $product = Product::whereKey($id)->lockForUpdate()->firstOrFail();
            $sheets = \App\Support\MeasurementProfiles::sheets($product->measurement_profiles);
            if (!hash_equals(\App\Support\MeasurementProfiles::version($sheets[$profile]), $validated['expected_version'])) {
                return response()->json(['message' => 'This measurement sheet changed. Reload before saving.'], 409);
            }
            $sheets[$profile] = $fields;
            $product->measurement_profiles = $sheets;
            $product->save();
            return response()->json([
                'profile' => $profile,
                'fields' => $fields,
                'version' => \App\Support\MeasurementProfiles::version($fields),
                'measurement_profiles' => $sheets,
                'measurement_profile_versions' => \App\Support\MeasurementProfiles::versions($sheets),
            ]);
        });
    }

    /**
     * POST /api/v1/admin/products
     *
     * Phase 2: accepts tax_rate_ids and syncs the product_tax_rates pivot after creation.
     */
    public function store(Request $request)
    {
        $validated = $request->validate([
            // Core
            'sku'                 => 'required|string|max:100|unique:products,sku',
            'slug'                => 'nullable|string|max:255|unique:products,slug',
            'category_id'         => 'nullable|exists:categories,id',
            'product_type'        => 'required|in:simple,variable,made_to_order',
            'status'              => 'required|in:draft,active,inactive,archived',
            'is_featured'         => 'boolean',
            'is_producible'       => 'boolean',
            'brand'               => 'nullable|string|max:100',
            'tax_class'           => 'nullable|string|max:50',
            'low_stock_threshold' => 'integer|min:0',
            'weight'              => 'nullable|numeric|min:0',
            'length'              => 'nullable|numeric|min:0',
            'width'               => 'nullable|numeric|min:0',
            'height'              => 'nullable|numeric|min:0',
            // Translations
            'translations'                          => 'required|array|min:1',
            'translations.*.language_code'          => 'required|string|max:10',
            'translations.*.name'                   => 'required|string|max:255',
            'translations.*.description'            => 'required|string',
            'translations.*.short_description'      => 'nullable|string',
            'translations.*.specifications'         => 'nullable|array',
            // Prices
            'prices'                                => 'required|array|min:1',
            'prices.*.currency_code'                => 'required|string|max:10|exists:currencies,code',
            'prices.*.regular_price'                => 'required|numeric|min:0',
            'prices.*.sale_price'                   => 'nullable|numeric|min:0',
            'prices.*.cost_price'                   => 'nullable|numeric|min:0',
            'prices.*.sale_start_date'              => 'nullable|date',
            'prices.*.sale_end_date'                => 'nullable|date|after:prices.*.sale_start_date',
            // SEO
            'seo'                                   => 'nullable|array',
            'seo.*.language_code'                   => 'required|string|max:10',
            'seo.*.meta_title'                      => 'nullable|string|max:255',
            'seo.*.meta_description'                => 'nullable|string',
            'seo.*.meta_keywords'                   => 'nullable|string',
            'seo.*.canonical_url'                   => 'nullable|url',
            'seo.*.og_title'                        => 'nullable|string|max:255',
            'seo.*.og_description'                  => 'nullable|string',
            // Measurements
            'measurements'                          => 'nullable|array',
            'measurements.*.name'                   => 'required_with:measurements|string|max:100',
            'measurements.*.unit'                   => 'nullable|string|max:30',
            'measurements.*.required'               => 'boolean',
            // Storefront selling-point features (icon + short line)
            'features'                              => 'nullable|array',
            'features.*.icon'                       => 'nullable|string|max:8',
            'features.*.text'                       => 'required_with:features|string|max:120',
            // Per-product production stage template - which stages this product's
            // orders pass through, in this order. Empty/null = all active stages.
            'production_stage_ids'                  => 'nullable|array',
            'production_stage_ids.*'                => 'integer|exists:production_stages,id',
            // Phase 2 - tax rate IDs
            'tax_rate_ids'                          => 'nullable|array',
            'tax_rate_ids.*'                        => 'integer|exists:tax_rates,id',
        ] + $this->catalogMetadataRules());

        DB::beginTransaction();
        try {
            $slug = $this->generateSlug(
                $validated['slug'] ?? collect($validated['translations'])->firstWhere('language_code', 'en')['name'] ?? $validated['sku']
            );

            // Without products.publish, what a person saves is a draft: someone
            // who may publish puts it on sale (App\Support\ProductEditGate).
            $heldAsDraft = $validated['status'] !== Product::STATUS_DRAFT
                && !\App\Support\ProductEditGate::mayPublish($request->user());
            if ($heldAsDraft) {
                $validated['status'] = Product::STATUS_DRAFT;
            }
            // A cost is set by someone who may set costs (products.edit_cost),
            // on a new product as on an existing one (PriceRowWriter).
            $costWritable = $request->user()->can('products.edit_cost');

            $product = Product::create([
                'created_by'          => $request->user()->id,
                'sku'                 => strtoupper($validated['sku']),
                'slug'                => $slug,
                'category_id'         => $validated['category_id'] ?? null,
                'product_type'        => $validated['product_type'],
                'status'              => $validated['status'],
                'is_featured'         => $validated['is_featured'] ?? false,
                'is_producible'       => $validated['is_producible'] ?? false,
                'brand'               => $validated['brand'] ?? null,
                'tax_class'           => $validated['tax_class'] ?? null,
                'low_stock_threshold' => $validated['low_stock_threshold'] ?? 5,
                'weight'              => $validated['weight'] ?? null,
                'length'              => $validated['length'] ?? null,
                'width'               => $validated['width'] ?? null,
                'height'              => $validated['height'] ?? null,
                'published_at'        => $validated['status'] === 'active' ? now() : null,
                'measurements'        => !empty($validated['measurements']) ? $validated['measurements'] : null,
                'features'            => !empty($validated['features']) ? array_values($validated['features']) : null,
                'catalog_metadata'    => $validated['catalog_metadata'] ?? null,
                'aliases'             => $validated['aliases'] ?? null,
                'production_stage_ids' => !empty($validated['production_stage_ids']) ? array_values(array_unique(array_map('intval', $validated['production_stage_ids']))) : null,
            ]);

            // Translations
            foreach ($validated['translations'] as $trans) {
                ProductTranslation::create([
                    'product_id'        => $product->id,
                    'language_code'     => $trans['language_code'],
                    'name'              => $trans['name'],
                    'description'       => $trans['description'],
                    'short_description' => $trans['short_description'] ?? '',
                    'specifications'    => $trans['specifications'] ?? null,
                ]);
            }

            // Base prices. Cost is kept on the KES row only — a cost sent on
            // another currency's row is dropped (PriceRowWriter).
            foreach (\App\Services\Approvals\PriceRowWriter::withCostOnKesOnly($validated['prices']) as $price) {
                ProductPrice::create([
                    'product_id'         => $product->id,
                    'product_variant_id' => null,
                    'currency_code'      => $price['currency_code'],
                    'regular_price'      => $price['regular_price'],
                    'sale_price'         => $price['sale_price'] ?? null,
                    'cost_price'         => $costWritable ? ($price['cost_price'] ?? null) : null,
                    'sale_start_date'    => $price['sale_start_date'] ?? null,
                    'sale_end_date'      => $price['sale_end_date'] ?? null,
                ]);
            }

            // SEO
            if (!empty($validated['seo'])) {
                foreach ($validated['seo'] as $seo) {
                    ProductSeo::create(array_merge(['product_id' => $product->id], $seo));
                }
            }

            // Phase 2 - sync tax rates
            $taxRateIds = $validated['tax_rate_ids'] ?? [];
            $this->syncTaxRates($product->id, $taxRateIds);

            DB::commit();

            ActivityLogService::log('created', $product, [
                'sku'    => $product->sku,
                'status' => $product->status,
            ]);

            $detail = $this->formatDetail($product->fresh()->load([
                'category', 'translations', 'prices', 'variants', 'images', 'seo',
            ]));
            $detail['tax_rate_ids'] = $taxRateIds;
            $detail['tax_rates']    = $this->loadTaxRates($product->id);

            return response()->json([
                'message' => $heldAsDraft
                    ? 'Saved as a draft. Someone who may publish products puts it on sale.'
                    : 'Product created successfully.',
                'saved_as_draft' => $heldAsDraft,
                'product' => CostVisibility::forViewer($detail, $request->user()),
            ], 201);

        } catch (\App\Exceptions\DiscountAboveMaximum|\Illuminate\Validation\ValidationException $e) {
            // A refusal the price record MEANT to give — the owner's 5% rule or
            // a sale price that is not a discount. Without this arm the catch
            // below answers 500, telling the editor the server broke.
            DB::rollBack();
            throw $e;
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to create product.');
        }
    }

    /**
     * PUT /api/v1/admin/products/{id}
     *
     * Phase 2: accepts tax_rate_ids and syncs the pivot.
     */
    public function update(Request $request, $id)
    {
        $product = Product::findOrFail($id);

        $validated = $request->validate([
            'sku'                 => ['sometimes', 'string', 'max:100', Rule::unique('products')->ignore($product->id)],
            'slug'                => ['sometimes', 'nullable', 'string', 'max:255', Rule::unique('products')->ignore($product->id)],
            'category_id'         => 'sometimes|nullable|exists:categories,id',
            'product_type'        => 'sometimes|in:simple,variable,made_to_order',
            'status'              => 'sometimes|in:draft,active,inactive,archived',
            'is_featured'         => 'sometimes|boolean',
            'is_producible'       => 'sometimes|boolean',
            'brand'               => 'sometimes|nullable|string|max:100',
            'tax_class'           => 'sometimes|nullable|string|max:50',
            'low_stock_threshold' => 'sometimes|integer|min:0',
            'weight'              => 'sometimes|nullable|numeric|min:0',
            'length'              => 'sometimes|nullable|numeric|min:0',
            'width'               => 'sometimes|nullable|numeric|min:0',
            'height'              => 'sometimes|nullable|numeric|min:0',
            'translations'                     => 'sometimes|array',
            'translations.*.language_code'     => 'required|string',
            'translations.*.name'              => 'required|string|max:255',
            'translations.*.description'       => 'required|string',
            'translations.*.short_description' => 'nullable|string',
            'translations.*.specifications'    => 'nullable|array',
            'prices'                           => 'sometimes|array',
            'prices.*.currency_code'           => 'required|string|exists:currencies,code',
            'prices.*.regular_price'           => 'required|numeric|min:0',
            'prices.*.sale_price'              => 'nullable|numeric|min:0',
            'prices.*.cost_price'              => 'nullable|numeric|min:0',
            'prices.*.sale_start_date'         => 'nullable|date',
            // The create path has always required this; the EDIT path did not,
            // so a window could be saved end-before-start and never open.
            'prices.*.sale_end_date'           => 'nullable|date|after_or_equal:prices.*.sale_start_date',
            'seo'                              => 'sometimes|array',
            'seo.*.language_code'              => 'required|string',
            'seo.*.meta_title'                 => 'nullable|string|max:255',
            'seo.*.meta_description'           => 'nullable|string',
            'seo.*.meta_keywords'              => 'nullable|string',
            'seo.*.canonical_url'              => 'nullable|url',
            'seo.*.og_title'                   => 'nullable|string|max:255',
            'seo.*.og_description'             => 'nullable|string',
            'measurements'                     => 'sometimes|nullable|array',
            'measurements.*.name'              => 'required_with:measurements|string|max:100',
            'measurements.*.unit'              => 'nullable|string|max:30',
            'measurements.*.required'          => 'boolean',
            'features'                         => 'sometimes|nullable|array',
            'features.*.icon'                  => 'nullable|string|max:8',
            'features.*.text'                  => 'required_with:features|string|max:120',
            'production_stage_ids'             => 'sometimes|nullable|array',
            'production_stage_ids.*'           => 'integer|exists:production_stages,id',
            // Phase 2 - tax rate IDs
            'tax_rate_ids'                     => 'sometimes|nullable|array',
            'tax_rate_ids.*'                   => 'integer|exists:tax_rates,id',
        ] + $this->catalogMetadataRules($product->id));

        // Putting a product on sale, taking it off or archiving it is
        // products.publish (App\Support\ProductEditGate). The form resends the
        // status with every save, so only a CHANGE is refused.
        if (isset($validated['status']) && $validated['status'] !== $product->status
            && !\App\Support\ProductEditGate::mayPublish($request->user())) {
            return response()->json([
                'message' => \App\Support\ProductEditGate::NO_PUBLISH,
                'code'    => 'PRODUCT_PUBLISH_REQUIRED',
            ], 403);
        }

        DB::beginTransaction();
        try {
            $coreFields = [
                'category_id', 'product_type', 'status', 'is_featured',
                'is_producible', 'brand', 'tax_class', 'low_stock_threshold',
                'weight', 'length', 'width', 'height',
            ];

            $update = [];

            if (array_key_exists('measurements', $validated)) {
                $update['measurements'] = !empty($validated['measurements'])
                    ? $validated['measurements']
                    : null;
            }

            if (array_key_exists('features', $validated)) {
                $update['features'] = !empty($validated['features'])
                    ? array_values($validated['features'])
                    : null;
            }

            if (array_key_exists('aliases', $validated)) {
                $update['aliases'] = $validated['aliases'];
            }
            if (array_key_exists('catalog_metadata', $validated)) {
                $update['catalog_metadata'] = $validated['catalog_metadata'];
            }

            if (array_key_exists('production_stage_ids', $validated)) {
                // Empty selection is stored as NULL = "all active stages", the
                // pre-template behaviour, so clearing the list is a safe reset
                // rather than a product whose orders would carry zero stages.
                $update['production_stage_ids'] = !empty($validated['production_stage_ids'])
                    ? array_values(array_unique(array_map('intval', $validated['production_stage_ids'])))
                    : null;
            }

            foreach ($coreFields as $field) {
                if (array_key_exists($field, $validated)) {
                    $update[$field] = $validated[$field];
                }
            }

            if (isset($validated['sku'])) {
                $update['sku'] = strtoupper($validated['sku']);
            }

            if (isset($validated['slug'])) {
                $update['slug'] = $this->generateSlug($validated['slug'], $product->id);
            }

            if (isset($validated['status']) && $validated['status'] === 'active' && !$product->published_at) {
                $update['published_at'] = now();
            }

            if (!empty($update)) {
                $product->update($update);
            }

            // Upsert translations
            if (!empty($validated['translations'])) {
                foreach ($validated['translations'] as $trans) {
                    ProductTranslation::updateOrCreate(
                        ['product_id' => $product->id, 'language_code' => $trans['language_code']],
                        [
                            'name'              => $trans['name'],
                            'description'       => $trans['description'],
                            'short_description' => $trans['short_description'] ?? '',
                            'specifications'    => $trans['specifications'] ?? null,
                        ]
                    );
                }
            }

            // Base prices (Phase 3C): a change to an existing price or cost is
            // a proposal — at once inside the maker's band, otherwise waiting
            // for signatures with the live value untouched. A cost-blind
            // editor (no products.edit_cost) leaves cost exactly as it was.
            $proposals = [];
            if (!empty($validated['prices'])) {
                foreach ($validated['prices'] as $price) {
                    array_push($proposals, ...app(\App\Services\Approvals\PriceRowWriter::class)
                        ->write($product->id, null, $price, $request->user(), true));
                }
            }

            // Upsert SEO
            if (!empty($validated['seo'])) {
                foreach ($validated['seo'] as $seo) {
                    ProductSeo::updateOrCreate(
                        ['product_id' => $product->id, 'language_code' => $seo['language_code']],
                        array_diff_key($seo, ['language_code' => true])
                    );
                }
            }

            // Phase 2 - sync tax rates (only if key was present in the request)
            if (array_key_exists('tax_rate_ids', $validated)) {
                $taxRateIds = $validated['tax_rate_ids'] ?? [];
                $this->syncTaxRates($product->id, $taxRateIds);
            }

            DB::commit();

            ActivityLogService::log('updated', $product, [
                'sku'    => $product->sku,
                'status' => $product->status,
            ]);

            $detail = $this->formatDetail($product->fresh()->load([
                'category', 'translations', 'prices', 'variants.prices', 'variants.images', 'images', 'seo',
            ]));
            $detail['tax_rate_ids'] = DB::table('product_tax_rates')->where('product_id', $id)->pluck('tax_rate_id')->toArray();
            $detail['tax_rates']    = $this->loadTaxRates($id);

            return response()->json([
                'message'   => \App\Services\Approvals\ProposalMessages::saved('Product updated successfully.', $proposals),
                'product'   => CostVisibility::forViewer($detail, $request->user()),
                'proposals' => \App\Services\Approvals\ProposalMessages::present($proposals, $request->user()),
            ]);

        } catch (\Illuminate\Http\Exceptions\HttpResponseException|\App\Exceptions\DiscountAboveMaximum|\Illuminate\Validation\ValidationException $e) {
            // A refusal the save MEANT to give — a proposal refused (one already
            // waiting, a value it cannot take; Phase 3C), the owner's 5% rule, or
            // a sale price that is not a discount: nothing of this save is kept,
            // and the reason reaches the editor. Without this arm the catch
            // below answers 500, telling the editor the server broke.
            DB::rollBack();
            throw $e;
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to update product.');
        }
    }

    /**
     * DELETE /api/v1/admin/products/{id}
     */
    public function destroy($id)
    {
        $product = Product::findOrFail($id);

        try {
            $inOrders = DB::table('order_items')
                ->whereExists(fn ($q) =>
                    $q->select(DB::raw(1))
                      ->from('product_variants')
                      ->whereColumn('product_variants.id', 'order_items.product_variant_id')
                      ->where('product_variants.product_id', $product->id)
                )
                ->exists();

            if ($inOrders) {
                return response()->json([
                    'message' => 'Cannot delete a product that has been ordered. Archive it instead.',
                ], 422);
            }
        } catch (\Exception) {}

        DB::beginTransaction();
        try {
            foreach ($product->images as $image) {
                $this->deleteImageFile($image->image_url);
            }

            // Phase 2 - remove tax rate assignments before deleting
            DB::table('product_tax_rates')->where('product_id', $product->id)->delete();

            $product->delete();
            DB::commit();

            ActivityLogService::log('deleted', $product, ['sku' => $product->sku]);

            return response()->json(['message' => 'Product deleted.']);
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to delete product.');
        }
    }

    // ── Status ─────────────────────────────────────────────────────────────────

    public function publish($id)
    {
        $product = Product::findOrFail($id);
        $product->update(['status' => 'active', 'published_at' => $product->published_at ?? now()]);

        try {
            ActivityLogService::log('product_published', $product, [
                'sku'  => $product->sku,
                'name' => $product->translations->firstWhere('language_code', 'en')?->name ?? $product->sku,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => 'Product published.',
            'product' => $this->formatDetail($product->fresh()->load(['translations', 'prices', 'variants', 'images', 'seo'])),
        ]);
    }

    public function archive($id)
    {
        $product = Product::findOrFail($id);
        $product->update(['status' => 'archived']);

        try {
            ActivityLogService::log('product_archived', $product, [
                'sku'  => $product->sku,
                'name' => $product->translations->firstWhere('language_code', 'en')?->name ?? $product->sku,
            ]);
        } catch (\Exception) {}

        return response()->json(['message' => 'Product archived.']);
    }

    // ── Images ─────────────────────────────────────────────────────────────────

    /**
     * POST /api/v1/admin/products/{id}/images
     */
    public function uploadImages(Request $request, $id)
    {
        $request->validate([
            'images'     => 'required|array|min:1|max:10',
            // 8 MB clears the client optimiser's 6 MB ceiling with headroom; the
            // browser compresses big phone photos to WebP before they get here.
            'images.*'   => 'image|mimes:jpeg,png,jpg,webp|max:8192',
            // Optional: scope these images to one variant (colourway). The
            // storefront shows a variant's own gallery when it has one, so a
            // blue cassock displays blue photos rather than the generic set.
            'variant_id' => 'nullable|integer',
        ]);

        $product   = Product::findOrFail($id);
        $variantId = $request->filled('variant_id') ? (int) $request->variant_id : null;
        if ($variantId !== null) {
            // A variant image must belong to a variant of THIS product.
            abort_unless(
                $product->variants()->whereKey($variantId)->exists(),
                422, 'That variant does not belong to this product.',
            );
        }

        // Primary + ordering are scoped: a variant has its own first image and
        // its own sort sequence, independent of the product-level gallery.
        $scope     = fn () => ProductImage::where('product_id', $product->id)
            ->where('product_variant_id', $variantId);
        $maxOrder  = (clone $scope())->max('sort_order') ?? 0;
        $isPrimary = !(clone $scope())->exists();
        $uploaded     = [];
        $imageService = app(ImageService::class);

        foreach ($request->file('images') as $i => $file) {
            $result = $imageService->process($file, "products/{$product->id}", 'product');

            $image = ProductImage::create([
                'product_id'         => $product->id,
                'product_variant_id' => $variantId,
                'image_url'          => $result['url'],
                'thumbnail_url'      => $result['thumbnail_url'] ?? $result['url'],
                'alt_text'           => $product->translations->firstWhere('language_code', 'en')?->name ?? '',
                'is_primary'         => $isPrimary && $i === 0,
                'sort_order'         => $maxOrder + $i + 1,
            ]);

            $uploaded[] = $image;
        }

        return response()->json([
            'message' => count($uploaded) . ' image(s) uploaded.',
            'images'  => $uploaded,
        ]);
    }

    /**
     * PUT /api/v1/admin/products/{productId}/images/{imageId}/primary
     */
    public function setPrimaryImage($productId, $imageId)
    {
        $image = ProductImage::where('product_id', $productId)->where('id', $imageId)->firstOrFail();

        // Primary is per-scope: setting a variant's hero resets only that
        // variant's images; setting a product-level hero resets only the
        // product-level (variant-less) set.
        ProductImage::where('product_id', $productId)
            ->where('product_variant_id', $image->product_variant_id)
            ->update(['is_primary' => false]);
        $image->update(['is_primary' => true]);

        return response()->json(['message' => 'Primary image updated.']);
    }

    /**
     * PUT /api/v1/admin/products/{id}/images/reorder
     */
    public function reorderImages(Request $request, $id)
    {
        $request->validate([
            'images'            => 'required|array',
            'images.*.id'       => 'required|integer',
            'images.*.sort_order' => 'required|integer',
        ]);

        foreach ($request->images as $item) {
            ProductImage::where('id', $item['id'])
                ->where('product_id', $id)
                ->update(['sort_order' => $item['sort_order']]);
        }

        return response()->json(['message' => 'Images reordered.']);
    }

    /**
     * DELETE /api/v1/admin/products/{id}/images/{imageId}
     */
    public function deleteImage($productId, $imageId)
    {
        $image     = ProductImage::where('product_id', $productId)->where('id', $imageId)->firstOrFail();
        $variantId = $image->product_variant_id;
        $wasPrimary = $image->is_primary;
        $this->deleteImageFile($image->image_url);
        $image->delete();

        // Reassign primary within the SAME scope so a variant that loses its
        // hero promotes another of its own images, not a product-level one.
        if ($wasPrimary) {
            ProductImage::where('product_id', $productId)
                ->where('product_variant_id', $variantId)
                ->orderBy('sort_order')
                ->first()?->update(['is_primary' => true]);
        }

        return response()->json(['message' => 'Image deleted.']);
    }

    // ── Video ──────────────────────────────────────────────────────────────────

    /**
     * POST /api/v1/admin/products/{id}/video
     *
     * One short, silent clip per product. The storefront plays it over the
     * still when a card is hovered (scrolled into view on phones) and leads
     * the product gallery with it. Uploading again replaces the clip and
     * removes the old file. Conversion (phone HEVC → small H.264 MP4) is
     * ProductVideoService's job; the product row only ever stores the URL.
     */
    public function uploadVideo(Request $request, $id)
    {
        $request->validate([
            // 100 MB, matching the ceiling every hop in front of us allows
            // (host nginx vhost, the image's nginx client_max_body_size and
            // PHP post_max_size in docker/). A larger file is rejected before
            // Laravel runs, so promising more here would only mislead. Size is
            // not what protects the site: the clip is re-encoded to 720p and
            // the first 12 seconds (config/video.php), so a 90 MB 4K phone
            // clip still reaches shoppers as ~2 MB.
            // Format is checked by extension in the service (phone .mov
            // uploads are routinely mislabelled by finfo).
            'video' => ['required', 'file', 'max:102400'],
        ]);

        $product = Product::findOrFail($id);

        // Park the file and hand the encoding to the queue. Doing it here held
        // a php-fpm worker for up to the ffmpeg budget — far past the browser's
        // patience, and with a few uploads at once, past the hub's.
        $stash = app(ProductVideoService::class)->stash($request->file('video'));

        // The old clip stays live and playable until the new one is ready; the
        // job swaps them and deletes it. A conversion that fails leaves the
        // product exactly as it was.
        $product->forceFill(['video_status' => 'processing'])->save();

        ConvertProductVideo::dispatch($product->id, $stash['path']);

        return response()->json([
            'message'      => 'Video uploaded — converting for the web. It will appear here shortly.',
            'video_status' => 'processing',
            'video_url'    => $product->video_url,
        ], 202);
    }

    /**
     * GET /api/v1/admin/products/{id}/video
     *
     * Where a queued conversion has got to. The admin polls this rather than
     * refetching the whole product with its images, prices and translations
     * every couple of seconds.
     */
    public function videoStatus($id)
    {
        $product = Product::findOrFail($id);

        return response()->json([
            'video_url'    => $product->video_url,
            'video_status' => $product->video_status,
        ]);
    }

    /**
     * DELETE /api/v1/admin/products/{id}/video
     */
    public function deleteVideo($id)
    {
        $product = Product::findOrFail($id);

        if ($product->video_url) {
            app(ProductVideoService::class)->delete($product->video_url);
        }
        // Clears 'processing' too: removing the video is also how an owner
        // gets out of a conversion that failed.
        $product->forceFill(['video_url' => null, 'video_status' => null])->save();

        return response()->json(['message' => 'Video removed.']);
    }

    // ── Variants ───────────────────────────────────────────────────────────────

    /**
     * Return $base if free, else the next available `$base-2`, `$base-3`, …
     * variant SKU. Lets bulk "Generate Variants" resolve colliding auto-generated
     * SKUs (e.g. two attribute values sharing a 3-letter abbreviation, or a combo
     * already stocked) instead of failing the whole save.
     */
    private function resolveUniqueVariantSku(string $base): string
    {
        $base = substr($base, 0, 100);
        if (!ProductVariant::where('sku', $base)->exists()) {
            return $base;
        }
        for ($i = 2; $i < 10000; $i++) {
            $candidate = substr($base, 0, 100 - strlen("-{$i}")) . "-{$i}";
            if (!ProductVariant::where('sku', $candidate)->exists()) {
                return $candidate;
            }
        }
        // Unreachable in practice; keep a deterministic fallback.
        return substr($base, 0, 90) . '-' . uniqid();
    }

    public function addVariant(Request $request, $productId)
    {
        $product = Product::findOrFail($productId);

        $validated = $request->validate([
            // Not `unique:` — a colliding SKU is auto-resolved to the next free
            // one below (…-GRE-MIN → …-GRE-MIN-2 → -3) rather than hard-rejected,
            // so bulk "Generate Variants" never fails on a duplicate abbreviation.
            'sku'          => "required|string|max:100",
            // With auto_name the server composes the merchandising name from the
            // product + attributes (ProductVariant::composeName), so the client
            // need not send one; manual creates still pass variant_name.
            'variant_name' => 'required_without:auto_name|nullable|string|max:255',
            'auto_name'    => 'sometimes|boolean',
            'attributes'   => 'nullable|array',
            'weight'       => 'nullable|numeric|min:0',
            'is_default'   => 'boolean',
            'is_active'    => 'boolean',
            'prices'                    => 'required|array|min:1',
            'prices.*.currency_code'    => 'required|string|exists:currencies,code',
            'prices.*.regular_price'    => 'required|numeric|min:0',
            'prices.*.sale_price'       => 'nullable|numeric|min:0',
            'prices.*.cost_price'       => 'nullable|numeric|min:0',
        ]);

        DB::beginTransaction();
        try {
            if ($validated['is_default'] ?? false) {
                $product->variants()->update(['is_default' => false]);
            }

            // Resolve a globally-unique SKU: if the requested one is taken, append
            // the next free numeric suffix (-2, -3, …). SKUs are stored uppercased,
            // so uniqueness is checked against the uppercased value.
            $sku = $this->resolveUniqueVariantSku(strtoupper($validated['sku']));

            // Compose the colour-led name server-side when asked, so every
            // generated variant reads the same regardless of client.
            $variantName = ($validated['auto_name'] ?? false)
                ? ProductVariant::composeName(
                    $product->translations->firstWhere('language_code', 'en')?->name
                        ?? $product->translations->first()?->name
                        ?? $product->sku,
                    $validated['attributes'] ?? [],
                )
                : ($validated['variant_name'] ?? '');

            $variant = $product->variants()->create([
                'sku'          => $sku,
                'variant_name' => $variantName,
                'attributes'   => $validated['attributes'] ?? [],
                'weight'       => $validated['weight'] ?? null,
                'is_default'   => $validated['is_default'] ?? false,
                'is_active'    => $validated['is_active'] ?? true,
            ]);

            // Cost on the KES row only, as on the product (PriceRowWriter).
            foreach (\App\Services\Approvals\PriceRowWriter::withCostOnKesOnly($validated['prices']) as $price) {
                ProductPrice::create([
                    'product_id'         => $productId,
                    'product_variant_id' => $variant->id,
                    'currency_code'      => $price['currency_code'],
                    'regular_price'      => $price['regular_price'],
                    'sale_price'         => $price['sale_price'] ?? null,
                    // Only from someone who may set costs (products.edit_cost).
                    'cost_price'         => $request->user()->can('products.edit_cost') ? ($price['cost_price'] ?? null) : null,
                ]);
            }

            // A variant sells at its product's price (owner, 2026-11-26):
            // whatever the form sent, the new variant takes the product's
            // figures in every currency the product is priced in.
            \App\Support\VariantPriceSync::followProduct((int) $productId, $request->user(), 'variant_created');

            DB::commit();

            try {
                ActivityLogService::log('product_variant_created', $product, [
                    'variant_id'   => $variant->id,
                    'sku'          => $variant->sku,
                    'variant_name' => $variant->variant_name,
                    'product_sku'  => $product->sku,
                ]);
            } catch (\Exception) {}

            return response()->json([
                'message' => 'Variant created.',
                'variant' => CostVisibility::forViewer($variant->load(['prices', 'images'])->toArray(), $request->user()),
            ], 201);

        } catch (\App\Exceptions\DiscountAboveMaximum|\Illuminate\Validation\ValidationException $e) {
            // A refusal the price record MEANT to give — the owner's 5% rule or
            // a sale price that is not a discount. Without this arm the catch
            // below answers 500, telling the editor the server broke.
            DB::rollBack();
            throw $e;
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to create variant.');
        }
    }

    public function updateVariant(Request $request, $productId, $variantId)
    {
        $variant = ProductVariant::where('product_id', $productId)->where('id', $variantId)->firstOrFail();

        $validated = $request->validate([
            'sku'          => ['sometimes', 'string', 'max:100', Rule::unique('product_variants')->ignore($variant->id)],
            'variant_name' => 'sometimes|string|max:255',
            'attributes'   => 'sometimes|nullable|array',
            'weight'       => 'sometimes|nullable|numeric|min:0',
            'is_default'   => 'sometimes|boolean',
            'is_active'    => 'sometimes|boolean',
            'prices'                    => 'sometimes|array',
            'prices.*.currency_code'    => 'required|string|exists:currencies,code',
            'prices.*.regular_price'    => 'required|numeric|min:0',
            'prices.*.sale_price'       => 'nullable|numeric|min:0',
            'prices.*.cost_price'       => 'nullable|numeric|min:0',
            'price_override'             => 'sometimes|array',
            'price_override.mode'        => 'required_with:price_override|in:custom,inherit',
            'price_override.kes_price'   => 'required_if:price_override.mode,custom|numeric|gt:0|max:9999999999.99',
            'price_override.clear_sale'  => 'sometimes|boolean',
        ]);

        DB::beginTransaction();
        try {
            // Serialize a variant price decision with new parent-currency
            // rows and price synchronization for this product.
            DB::table('products')->where('id', $productId)->lockForUpdate()->first(['id']);
            if (isset($validated['is_default']) && $validated['is_default']) {
                ProductVariant::where('product_id', $productId)->update(['is_default' => false]);
            }

            $updateData = array_intersect_key($validated, array_flip([
                'variant_name', 'attributes', 'weight', 'is_default', 'is_active',
            ]));
            if (isset($validated['sku'])) {
                $updateData['sku'] = strtoupper($validated['sku']);
            }

            if ($updateData !== []) {
                $variant->update($updateData);
            }

            // Same rule as update() (Phase 3C): price and cost changes are proposals.
            $proposals = [];
            if (!empty($validated['prices'])) {
                foreach ($validated['prices'] as $price) {
                    array_push($proposals, ...app(\App\Services\Approvals\PriceRowWriter::class)
                        ->write((int) $productId, $variant->id, $price, $request->user(), false));
                }
            }

            if (isset($validated['price_override'])) {
                $proposal = app(\App\Services\Approvals\ProposalService::class)
                    ->propose('variant_price_override', (int) $variant->id, $validated['price_override'], $request->user());
                if ($proposal) $proposals[] = $proposal;
            }

            DB::commit();

            try {
                $product = \App\Models\Product::find($productId);
                ActivityLogService::log('product_variant_updated', $product, [
                    'variant_id'   => $variant->id,
                    'sku'          => $variant->sku,
                    'variant_name' => $variant->variant_name,
                    'changes'      => array_keys($updateData),
                ]);
            } catch (\Exception) {}

            return response()->json([
                'message'   => \App\Services\Approvals\ProposalMessages::saved('Variant updated.', $proposals),
                'variant'   => CostVisibility::forViewer($variant->fresh()->load(['prices', 'images'])->toArray(), $request->user()),
                'proposals' => \App\Services\Approvals\ProposalMessages::present($proposals, $request->user()),
            ]);

        } catch (\Illuminate\Http\Exceptions\HttpResponseException|\App\Exceptions\DiscountAboveMaximum|\Illuminate\Validation\ValidationException $e) {
            // As in update(): a proposal refused, the 5% rule, or a sale price
            // that is not a discount — rolled back, the reason passed on.
            DB::rollBack();
            throw $e;
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to update variant.');
        }
    }

    public function deleteVariant($productId, $variantId)
    {
        $variant = ProductVariant::where('product_id', $productId)->where('id', $variantId)->firstOrFail();

        $inOrders = DB::table('order_items')->where('product_variant_id', $variantId)->exists();
        if ($inOrders) {
            return response()->json(['message' => 'Cannot delete a variant that has been ordered.'], 422);
        }

        $variantSku  = $variant->sku;
        $variantName = $variant->variant_name;
        $variant->delete();

        try {
            $product = \App\Models\Product::find($productId);
            ActivityLogService::log('product_variant_deleted', $product, [
                'variant_id'   => $variantId,
                'sku'          => $variantSku,
                'variant_name' => $variantName,
            ]);
        } catch (\Exception) {}

        return response()->json(['message' => 'Variant deleted.']);
    }

    // ── Bulk import ────────────────────────────────────────────────────────────

    public function bulkImport(Request $request)
    {
        $request->validate([
            'file' => 'required|file|mimes:csv,txt|max:5120',
        ]);

        $file   = $request->file('file');
        $handle = fopen($file->getRealPath(), 'r');

        if ($handle === false) {
            return response()->json(['message' => 'Could not read the file.'], 422);
        }

        $headers  = null;
        $imported = 0;
        $errors   = [];
        $row      = 0;

        DB::beginTransaction();
        try {
            while (($line = fgetcsv($handle)) !== false) {
                $row++;
                if ($row === 1) {
                    $headers = array_map('trim', $line);
                    continue;
                }

                if (count($line) < count($headers ?? [])) continue;

                $record = array_combine($headers, array_map('trim', $line));

                if (empty($record['name_en']) || empty($record['sku'])) {
                    $errors[] = "Row {$row}: name_en and sku are required.";
                    continue;
                }

                try {
                    $product = Product::create([
                        'sku'             => strtoupper($record['sku']),
                        'slug'            => $this->generateSlug($record['name_en']),
                        'category_id'     => !empty($record['category_id']) ? (int) $record['category_id'] : null,
                        'product_type'    => in_array($record['product_type'] ?? '', ['simple', 'variable', 'made_to_order']) ? $record['product_type'] : 'simple',
                        'status'          => in_array($record['status'] ?? '', ['draft', 'active', 'inactive', 'archived']) ? $record['status'] : 'draft',
                        'is_featured'     => filter_var($record['is_featured'] ?? false, FILTER_VALIDATE_BOOLEAN),
                        'is_producible'   => filter_var($record['is_producible'] ?? false, FILTER_VALIDATE_BOOLEAN),
                        'brand'           => $record['brand'] ?? null,
                        'weight'          => !empty($record['weight']) ? (float) $record['weight'] : null,
                        'low_stock_threshold' => (int) ($record['low_stock_threshold'] ?? 5),
                        'published_at'    => ($record['status'] ?? '') === 'active' ? now() : null,
                    ]);

                    ProductTranslation::create([
                        'product_id'        => $product->id,
                        'language_code'     => 'en',
                        'name'              => $record['name_en'],
                        'description'       => $record['description_en'],
                        'short_description' => $record['short_description_en'] ?? '',
                    ]);

                    if (!empty($record['price_kes'])) {
                        ProductPrice::create([
                            'product_id'         => $product->id,
                            'product_variant_id' => null,
                            'currency_code'      => 'KES',
                            'regular_price'      => (float) $record['price_kes'],
                            'cost_price'         => !empty($record['cost_kes']) ? (float) $record['cost_kes'] : null,
                        ]);
                    }

                    if (!empty($record['price_usd'])) {
                        ProductPrice::create([
                            'product_id'         => $product->id,
                            'product_variant_id' => null,
                            'currency_code'      => 'USD',
                            'regular_price'      => (float) $record['price_usd'],
                        ]);
                    }

                    $imported++;
                } catch (\Exception $e) {
                    $errors[] = "Row {$row}: " . ServerError::message($e, 'could not be saved.', ['row' => $row]);
                }
            }

            fclose($handle);
            DB::commit();

        } catch (\Exception $e) {
            DB::rollBack();
            fclose($handle);
            return ServerError::respond($e, 'Import failed.');
        }

        try {
            ActivityLogService::log('products_bulk_imported', null, [
                'imported_count' => $imported,
                'error_count'    => count($errors),
                'filename'       => $request->file('file')->getClientOriginalName(),
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message'  => "{$imported} product(s) imported successfully.",
            'imported' => $imported,
            'errors'   => $errors,
        ]);
    }

    /**
     * GET /api/v1/admin/products/export-template
     */
    public function exportTemplate()
    {
        $headers = [
            'sku', 'name_en', 'description_en', 'short_description_en',
            'category_id', 'product_type', 'status', 'price_kes', 'price_usd',
            'cost_kes', 'brand', 'weight', 'is_featured', 'is_producible', 'low_stock_threshold',
        ];

        $example = [
            'BH-001', 'Classic Ankara Dress', 'A beautiful Ankara dress...', 'Made from quality Ankara fabric.',
            '1', 'simple', 'draft', '2500', '19.50',
            '1200', 'Bethany House', '0.5', 'false', 'true', '5',
        ];

        $csv = implode(',', $headers) . "\n" . implode(',', $example) . "\n";

        return response($csv, 200, [
            'Content-Type'        => 'text/csv',
            'Content-Disposition' => 'attachment; filename=products-import-template.csv',
        ]);
    }

    // =========================================================================
    // PRIVATE HELPERS
    // =========================================================================

    /**
     * Sync the product_tax_rates pivot.
     * Deletes all existing assignments then re-inserts the provided IDs.
     */
    private function syncTaxRates(int $productId, array $taxRateIds): void
    {
        DB::table('product_tax_rates')->where('product_id', $productId)->delete();

        if (!empty($taxRateIds)) {
            $now     = now();
            $inserts = array_map(fn ($rateId) => [
                'product_id'  => $productId,
                'tax_rate_id' => (int) $rateId,
                'created_at'  => $now,
                'updated_at'  => $now,
            ], array_unique($taxRateIds));

            DB::table('product_tax_rates')->insert($inserts);
        }

        TaxCalculationService::invalidateProductCache($productId);
    }

    /**
     * Fetch tax rate rows for a product (used in response formatting).
     */
    private function loadTaxRates(int $productId): array
    {
        return DB::table('product_tax_rates as ptr')
            ->join('tax_rates as tr', 'ptr.tax_rate_id', '=', 'tr.id')
            ->where('ptr.product_id', $productId)
            ->select('tr.id', 'tr.name', 'tr.rate', 'tr.code', 'tr.tax_type', 'tr.is_default', 'tr.is_active')
            ->get()
            ->toArray();
    }

    private function generateSlug(string $base, ?int $excludeId = null): string
    {
        $slug     = Str::slug($base);
        $original = $slug;
        $i        = 1;

        while (
            Product::withTrashed()->where('slug', $slug)
                ->when($excludeId, fn ($q) => $q->where('id', '!=', $excludeId))
                ->exists()
        ) {
            $slug = "{$original}-{$i}";
            $i++;
        }

        return $slug;
    }

    private function deleteImageFile(string $url): void
    {
        try {
            app(ImageService::class)->delete($url, 'public');
        } catch (\Exception) {}
    }

    /**
     * What the signed-in person may do with this product, so the console shows
     * only the buttons that will work (App\Support\ProductEditGate decides;
     * the routes enforce it). Empty for the public storefront.
     *
     * @return array<string, bool>
     */
    private static function editFlags(Product $product): array
    {
        $user = request()->user();
        if (!$user) {
            return [];
        }

        return [
            'can_edit'    => $user->can('products.edit') && \App\Support\ProductEditGate::mayEdit($user, $product),
            'can_publish' => \App\Support\ProductEditGate::mayPublish($user),
        ];
    }

    private function formatListItem(Product $product): array
    {
        $enTrans   = $product->translations->firstWhere('language_code', 'en');
        $productImages = $product->images->whereNull('product_variant_id');
        $primary   = $productImages->firstWhere('is_primary', true) ?? $productImages->first();
        $basePrice = $product->prices->whereNull('product_variant_id')->firstWhere('currency_code', 'KES');

        return self::editFlags($product) + [
            'id'                  => $product->id,
            'uuid'                => $product->uuid,
            'sku'                 => $product->sku,
            'slug'                => $product->slug,
            'status'              => $product->status,
            'product_type'        => $product->product_type,
            'is_featured'         => (bool) $product->is_featured,
            'is_producible'       => (bool) $product->is_producible,
            'brand'               => $product->brand,
            'low_stock_threshold' => $product->low_stock_threshold,
            'published_at'        => $product->published_at,
            'created_at'          => $product->created_at,
            'category'            => $product->category ? ['id' => $product->category->id, 'name_en' => $product->category->name_en] : null,
            // Per-product measurement fields ({name, unit, required}) so pickers can
            // render the structured MTO-style measurement form on selection.
            'measurements'        => $product->measurements ?? [],
            'measurement_profiles' => $product->measurement_profiles,
            'measurement_profile_versions' => \App\Support\MeasurementProfiles::versions($product->measurement_profiles),
            'en_translation'      => $enTrans ? ['name' => $enTrans->name, 'short_description' => $enTrans->short_description] : null,
            'primary_image'       => $primary ? ['id' => $primary->id, 'image_url' => $primary->image_url, 'alt_text' => $primary->alt_text] : null,
            'base_price'          => $basePrice ? ['regular_price' => $basePrice->regular_price, 'sale_price' => $basePrice->sale_price, 'currency_code' => 'KES'] : null,
            'variants_count'      => $product->variants_count ?? 0,
            // Clip state, so the bulk clips page can say which products already
            // have one (and which are mid-conversion) without a detail call each.
            'video_url'           => $product->video_url,
            'video_status'        => $product->video_status,
        ];
    }

    private function formatDetail(Product $product, bool $includePriceOverrideMode = true): array
    {
        return self::editFlags($product) + [
            'id'                  => $product->id,
            'uuid'                => $product->uuid,
            'sku'                 => $product->sku,
            'slug'                => $product->slug,
            'category_id'         => $product->category_id,
            'product_type'        => $product->product_type,
            'status'              => $product->status,
            'is_featured'         => (bool) $product->is_featured,
            'is_producible'       => (bool) $product->is_producible,
            'brand'               => $product->brand,
            'tax_class'           => $product->tax_class,
            'low_stock_threshold' => $product->low_stock_threshold,
            'weight'              => $product->weight,
            'length'              => $product->length,
            'width'               => $product->width,
            'height'              => $product->height,
            'published_at'        => $product->published_at,
            'created_at'          => $product->created_at,
            'updated_at'          => $product->updated_at,
            'category'            => $product->category ? ['id' => $product->category->id, 'name_en' => $product->category->name_en, 'slug' => $product->category->slug, 'icon' => $product->category->icon, 'color' => $product->category->color] : null,
            'translations'        => $product->translations->values(),
            'prices'              => $product->prices->whereNull('product_variant_id')->values(),
            'variants'            => $product->variants->map(fn ($v) => [
                'id'           => $v->id,
                'sku'          => $v->sku,
                'variant_name' => $v->variant_name,
                'attributes'   => $v->attributes,
                'weight'       => $v->weight,
                'is_default'   => (bool) $v->is_default,
                'is_active'    => (bool) $v->is_active,
                'prices'       => $v->prices->values(),
                'images'       => $v->images->values(),
            ] + ($includePriceOverrideMode ? ['price_override_mode' => $v->price_override_mode] : []))->values(),
            'images'              => $product->images->whereNull('product_variant_id')->sortBy('sort_order')->values(),
            // Short product clip (hover-to-play on storefront cards). Null when none.
            'video_url'           => $product->video_url,
            'seo'                 => $product->seo->values(),
            'measurements'        => $product->measurements ?? [],
            'measurement_profiles' => $product->measurement_profiles,
            'measurement_profile_versions' => \App\Support\MeasurementProfiles::versions($product->measurement_profiles),
            // features/aliases were populated for the whole catalog on
            // 2026-07-30 but this formatter never exposed them — the admin
            // Features tab loaded an empty list (and a Save from that state
            // would have wiped the stored values).
            'features'            => $product->features ?? [],
            'catalog_metadata'    => $product->catalog_metadata,
            'aliases'             => $product->aliases ?? [],
            // tax_rate_ids and tax_rates are added in adminShow/store/update
            'tax_rate_ids'        => [],
            'tax_rates'           => [],
        ];
    }

    private function formatPublic(Product $product): array
    {
        return $this->formatDetail($product, false);
    }
}
