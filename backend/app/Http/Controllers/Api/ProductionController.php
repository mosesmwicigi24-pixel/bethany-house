<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\BillOfMaterial;
use App\Models\InventoryItem;
use App\Models\Material;
use App\Models\MaterialAllocation;
use App\Models\MaterialInventory;
use App\Models\Product;
use App\Models\Channel;
use App\Models\Order;
use App\Models\ProductionOrder;
use App\Models\ProductionOrderBatch;
use App\Models\ProductionTaskBatchProgress;
use App\Models\ProductionStage;
use App\Models\ProductionTask;
use App\Models\ProductionAutoAssigneeRule;
use App\Models\ProductionOrderApproval;
use App\Models\ProductionOrderAssignee;
use App\Models\User;
use App\Services\ChannelPosting;
use App\Services\ContextChannels;
use App\Services\MtoFulfilment;
use App\Services\NotificationService;
use App\Services\ActivityLogService;
use App\Services\IntelligenceService;
use App\Services\ProductSerialService;
use App\Support\MakerChecker;
use App\Support\OrderMakers;
use App\Support\OrderStatusMachine;
use App\Support\ProductionPayload;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use App\Support\ServerError;

class ProductionController extends Controller
{
    /**
     * 422 unless the order still accepts floor work (pending, in_progress,
     * on_hold — ProductionOrder::FLOOR_WORK_STATUSES). One refusal for every
     * endpoint that changes an order's work, managers included: a closed
     * order is history, whoever is asking.
     */
    private function floorWorkRefusal(?ProductionOrder $order): ?\Illuminate\Http\JsonResponse
    {
        if ($order && $order->acceptsFloorWork()) {
            return null;
        }

        $message = match ($order?->status) {
            'draft'      => 'This order has not been confirmed yet - there is no work to record on it.',
            'qc_pending' => 'This order is with Quality Control - its counts are locked while it is inspected.',
            'qc_failed'  => 'This order failed Quality Control - a manager must decide what happens next.',
            'qc_passed', 'completed' => 'This order is finished - its work can no longer be changed.',
            'cancelled'  => 'This order was cancelled - its work can no longer be changed.',
            default      => 'This order can no longer be changed.',
        };

        return response()->json([
            'message'      => $message,
            'code'         => 'ORDER_CLOSED_FOR_FLOOR_WORK',
            'order_status' => $order?->status,
        ], 422);
    }

    /** The order row, locked until the open transaction ends. */
    private function lockOrder(int $orderId): ?ProductionOrder
    {
        return ProductionOrder::whereKey($orderId)->lockForUpdate()->first();
    }

    // =========================================================================
    // GET /admin/production-orders
    // =========================================================================

    public function index(Request $request)
    {
        // Workers only ever see their own slice of the floor - see scopeVisibleTo.
        $query = ProductionOrder::visibleTo($request->user())->with([
            'product:id,sku',
            'product.translations' => fn ($q) => $q->where('language_code', 'en')->select('product_id', 'name'),
            'variant:id,variant_name,sku',
            'tasks.stage',
            'tasks.assignedTo:id,first_name,last_name',
            'createdBy:id,first_name,last_name',
            'customerOrder:id,order_number,customer_id,customer_first_name,customer_last_name,customer_phone,customer_email',
            // Both customer routes are eager-loaded so ProductionOrder's
            // customer_label/customer_contact accessors resolve without N+1:
            // a job raised straight against a customer, and the customer
            // record behind a sales order whose snapshot names are blank.
            'customer:id,first_name,last_name,phone',
            'customerOrder.customer:id,first_name,last_name,phone',
        ]);

        if ($request->filled('status')) {
            $statuses = array_values(array_filter(array_map('trim', explode(',', $request->status))));
            if (count($statuses) === 1) {
                $query->where('status', $statuses[0]);
            } elseif (count($statuses) > 1) {
                $query->whereIn('status', $statuses);
            }
        }
        if ($request->filled('priority')) $query->where('priority', $request->priority);
        // The admin's "All Types / For Stock / Customer Orders" select has always
        // sent ?type=, and nothing ever read it — picking "Customer Orders"
        // silently returned every row.
        if ($request->filled('type') && in_array($request->type, ['stock', 'customer'], true)) {
            $query->where('is_customer_order', $request->type === 'customer');
        }
        if ($request->filled('outlet_id')) $query->where('outlet_id', $request->outlet_id);
        if ($request->filled('product_id')) $query->where('product_id', $request->product_id);

        if ($request->filled('search')) {
            $search = (string) $request->search;
            $like = \App\Support\CustomerSearch::contains($search);
            $canSeeContacts = $request->user()?->can('customers.view') ?? false;
            $phone = $canSeeContacts ? \App\Support\CustomerSearch::wholePhone(trim($search)) : null;
            $matchCustomer = static function ($customer) use ($like, $phone, $canSeeContacts) {
                $customer->whereRaw("CONCAT(first_name, ' ', last_name) ILIKE ?", [$like])
                    ->when($canSeeContacts, fn ($q) => $q->orWhere('phone', 'ILIKE', $like))
                    ->when($phone !== null, fn ($q) => $q->orWhereRaw('normalize_phone(phone) = normalize_phone(?)', [$phone]));
            };

            $query->where(function ($q) use ($like, $phone, $canSeeContacts, $matchCustomer) {
                $q->where('order_number', 'ILIKE', $like)
                    ->orWhereHas('product.translations', fn ($translation) => $translation->where('name', 'ILIKE', $like))
                    ->orWhereHas('customer', $matchCustomer)
                    ->orWhereHas('customerOrder', fn ($order) =>
                        $order->where('order_number', 'ILIKE', $like)
                            ->orWhereRaw("CONCAT(COALESCE(customer_first_name,''), ' ', COALESCE(customer_last_name,'')) ILIKE ?", [$like])
                            ->when($canSeeContacts, fn ($sales) => $sales->orWhere('customer_phone', 'ILIKE', $like))
                            ->when($phone !== null, fn ($sales) => $sales->orWhereRaw('normalize_phone(customer_phone) = normalize_phone(?)', [$phone]))
                            ->orWhereHas('customer', $matchCustomer));
            });
        }

        if ($request->filled('due_before')) $query->whereDate('due_date', '<=', $request->due_before);
        if ($request->filled('overdue'))     $query->where('due_date', '<', now())->whereNotIn('status', ['completed', 'cancelled']);

        $sortBy = in_array($request->get('sort_by'), ['due_date', 'priority', 'created_at', 'status'])
            ? $request->get('sort_by') : 'created_at';
        $query->orderBy($sortBy, $request->get('sort_order', 'desc'));

        // Stats alongside list — over the same orders the list may show
        // (visibleTo), not the whole shop: a tailor's tiles read "3 in
        // progress" above a list of 2 (Tailor View Cycle 2, F5/B26).
        $visible = fn () => ProductionOrder::query()->visibleTo($request->user());
        $stats = [
            'draft'       => $visible()->where('status', 'draft')->count(),
            'pending'     => $visible()->where('status', 'pending')->count(),
            'in_progress' => $visible()->where('status', 'in_progress')->count(),
            'qc_pending'  => $visible()->where('status', 'qc_pending')->count(),
            // The QC screen's tiles read these, whichever tab is open — they
            // used to count only the rows loaded for the current tab.
            'qc_passed'   => $visible()->where('status', 'qc_passed')->count(),
            'qc_failed'   => $visible()->where('status', 'qc_failed')->count(),
            'completed'   => $visible()->where('status', 'completed')->count(),
            'overdue'     => $visible()->where('due_date', '<', now())
                                ->whereNotIn('status', ['completed', 'cancelled', 'draft'])->count(),
        ];

        $orders = $query->paginate((int) $request->get('per_page', 20));

        return response()->json([
            // Contacts and cost per viewer — see ProductionPayload.
            'data'  => ProductionPayload::forViewer($this->transformList($orders->items()), $request->user()),
            'meta'  => [
                'current_page' => $orders->currentPage(),
                'last_page'    => $orders->lastPage(),
                // FIX: from/to were missing - the frontend pagination footer
                // ("Showing {from}-{to} of {total}") needs these, same as every
                // other paginated list page (StockTransfersPage, PurchaseOrdersPage,
                // PurchaseReturnsPage, StockAdjustmentsPage, etc). Without them
                // the footer rendered "Showing undefined-undefined of N".
                'from'         => $orders->firstItem(),
                'to'           => $orders->lastItem(),
                'total'        => $orders->total(),
            ],
            'stats' => $stats,
        ]);
    }

    // =========================================================================
    // GET /admin/production-orders/{id}
    // =========================================================================

    public function show($id)
    {
        $order = ProductionOrder::visibleTo(request()->user())->with([
            'batches',
            'tasks.batchProgress',
            'product:id,sku',
            'product.translations' => fn ($q) => $q->where('language_code', 'en')->select('product_id', 'name'),
            'product.images' => fn ($q) => $q->where('is_primary', true)->select('product_id', 'image_url'),
            'variant:id,variant_name,sku',
            'customerOrder:id,order_number,customer_id,customer_first_name,customer_last_name,customer_phone,customer_email',
            'customer:id,first_name,last_name,phone',
            'customerOrder.customer:id,first_name,last_name,phone',
            'outlet:id,name',
            'tasks.stage:id,name,slug,sort_order',
            'tasks.assignedTo:id,first_name,last_name',
            'materialAllocations.material:id,name,code,unit_of_measure',
            'createdBy:id,first_name,last_name',
        ])->findOrFail($id);

        // Active BOM for this product
        $bom = BillOfMaterial::with(['items.material.inventory'])
            ->where('product_id', $order->product_id)
            ->where('is_active', true)
            ->first();

        // Material availability check
        $materialRequirements = $this->calculateMaterialRequirements($bom, $order->quantity);

        $data = $order->toArray();
        $data['product_name'] = $order->product->translations->first()?->name ?? $order->product->sku;
        $data['product_image'] = $order->product->images->first()?->image_url;
        $data['bom']  = $bom?->toArray();
        $data['material_requirements'] = $materialRequirements;
        // One progress figure on every surface (Production UI Cycle 1): the
        // whole pipeline's pieces, not this viewer's stages or a stage count.
        $progress = \App\Support\OrderProgress::for([$order])[$order->id] ?? null;
        $data['progress'] = $progress;
        $data['completion_percentage'] = $progress['percent'] ?? 0;
        $data['current_stage'] = $this->getCurrentStage($order);

        // A tailor opens this for their own job: no customer contacts without
        // customers.view, no BOM or material cost without products.view_cost.
        return response()->json(['order' => ProductionPayload::forViewer($data, request()->user())]);
    }

    // =========================================================================
    // POST /admin/production-orders
    // =========================================================================

    public function store(Request $request)
    {
        $validated = $request->validate([
            'product_id'           => 'required|exists:products,id',
            'product_variant_id'   => 'nullable|exists:product_variants,id',
            'quantity'             => 'required|integer|min:1',
            'priority'             => 'required|in:low,normal,high,urgent',
            'due_date'             => 'required|date|after:today',
            'customer_order_id'    => 'nullable|exists:orders,id',
            'order_item_id'        => 'nullable|exists:order_items,id',
            'outlet_id'            => 'nullable|exists:outlets,id',
            'specifications'       => 'nullable|array',
            'measurements'         => 'nullable|array',
            'customer_preferences' => 'nullable|array',
            'notes'                => 'nullable|string|max:2000',
            'is_customer_order'    => 'nullable|boolean',
        ]);

        $product = Product::findOrFail($validated['product_id']);

        // Get active BOM
        $bom = BillOfMaterial::with('items.material.inventory')
            ->where('product_id', $product->id)
            ->where('is_active', true)
            ->first();

        // BOM is optional for draft orders - can be defined before confirming
        $bomWarnings = [];
        $requirements = [];
        $shortages    = [];
        if ($bom) {
            $requirements = $this->calculateMaterialRequirements($bom, $validated['quantity']);
            $shortages    = array_filter($requirements, fn ($r) => $r['is_short']);
        } else {
            $bomWarnings[] = 'No active Bill of Materials found. Please define a BOM before starting production.';
        }

        DB::beginTransaction();
        try {
            $order = ProductionOrder::create([
                'product_id'           => $validated['product_id'],
                'product_variant_id'   => $validated['product_variant_id'] ?? null,
                'quantity'             => $validated['quantity'],
                'priority'             => $validated['priority'],
                'due_date'             => $validated['due_date'],
                'customer_order_id'    => $validated['customer_order_id'] ?? null,
                'order_item_id'        => $validated['order_item_id'] ?? null,
                'outlet_id'            => $validated['outlet_id'] ?? null,
                'specifications'       => $validated['specifications'] ?? null,
                'measurements'         => $validated['measurements'] ?? null,
                'customer_preferences' => $validated['customer_preferences'] ?? null,
                'notes'                => $validated['notes'] ?? null,
                'status'               => 'draft',
                // is_customer_order is true when customer_order_id is present OR explicitly set
                'is_customer_order'    => $validated['is_customer_order']
                                            ?? (isset($validated['customer_order_id']) && $validated['customer_order_id'] !== null),
                'created_by'           => $request->user()->id,
            ]);

            // Tasks are created on confirm (draft -> pending). Don't pollute the production
            // floor board with unconfirmed/unpaid orders.
            if ($order->status !== 'draft') {
                // Stages come from the product's template (all active stages when
                // the product has none) — see ProductionOrder::seedTasks.
                $order->seedTasks();
            }

            // Pre-allocate materials from BOM (guarded - BOM is optional)
            if ($bom && $bom->items) {
                foreach ($bom->items as $bomItem) {
                    $required = round($bomItem->quantity * $validated['quantity'], 4);
                    MaterialAllocation::create([
                        'production_order_id' => $order->id,
                        'material_id'         => $bomItem->material_id,
                        'quantity_required'   => $required,
                        'quantity_allocated'  => 0,
                        'quantity_used'       => 0,
                        'quantity_returned'   => 0,
                    ]);
                }
            }

            DB::commit();

            // ── Audit + Notification ──────────────────────────────────────────
            $productName = $product->translations?->first()?->name ?? $product->sku ?? "Product #{$product->id}";
            ActivityLogService::log('created', $order, [
                'product_name'  => $productName,
                'quantity'      => $validated['quantity'],
                'priority'      => $validated['priority'],
                'due_date'      => $validated['due_date'],
                'has_bom'       => $bom !== null,
            ], "Created production order {$order->order_number} for {$validated['quantity']}x {$productName}");

            NotificationService::productionOrderCreated(
                $order->id,
                $order->order_number,
                $productName,
                $validated['quantity']
            );

            return response()->json([
                'message'  => 'Production order created successfully.',
                'order'    => ProductionPayload::forViewer($order->load(['tasks.stage', 'materialAllocations.material']), $request->user()),
                'warnings' => array_merge(
                    $bomWarnings,
                    !empty($shortages) ? ['Some materials are insufficient. Review and allocate before starting.'] : []
                ),
            ], 201);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to create production order.');
        }
    }

    // =========================================================================
    // PUT /admin/production-orders/{id}
    // =========================================================================

    public function update(Request $request, $id)
    {
        $order = ProductionOrder::findOrFail($id);

        if (in_array($order->status, ['completed', 'cancelled'])) {
            return response()->json(['message' => 'Cannot edit a completed or cancelled production order.'], 422);
        }

        $validated = $request->validate([
            'quantity'                  => 'sometimes|integer|min:1',
            'priority'                  => 'sometimes|in:low,normal,high,urgent',
            'due_date'                  => 'sometimes|date',
            // Customer-facing dates: when they come in to be fitted, and when
            // they collect. Amendable like the schedule; audit-trailed the same.
            'fitting_date'              => 'nullable|date',
            'collection_date'           => 'nullable|date',
            'estimated_completion_date' => 'nullable|date',
            'specifications'            => 'nullable|array',
            'measurements'              => 'nullable|array',
            'customer_preferences'      => 'nullable|array',
            'notes'                     => 'nullable|string|max:2000',
            'target_outlet_id'          => 'nullable|exists:outlets,id',
        ]);

        // Quantity is structural, not cosmetic. Confirmation mints one serial per
        // unit and material allocations were sized from it — editing the number
        // afterwards would leave an order that silently disagrees with its own
        // serials and materials. Amend it while the order is a draft; after that,
        // the honest paths are cancel-and-reraise or a second order for the
        // difference.
        $quantityChanged = array_key_exists('quantity', $validated)
            && (int) $validated['quantity'] !== (int) $order->quantity;
        $origQty = (int) $order->quantity;
        $newQty = $quantityChanged ? (int) $validated['quantity'] : $origQty;
        $reducing = $quantityChanged && $newQty < $origQty;

        // Quantity on a non-draft order is structural — serials and material
        // requirements were sized from it at confirmation. A draft may change
        // freely. Past draft, only a privileged holder (production.delete_order,
        // super_admin) may REDUCE it, and never below the work already done.
        if ($quantityChanged && $order->status !== 'draft') {
            if (!$request->user()->can('production.delete_order')) {
                return response()->json([
                    'message' => 'Quantity can only be changed while the order is still a draft — '
                        . 'serials and material requirements were generated from it at confirmation. '
                        . 'Cancel and re-raise, or raise a second order for the difference.',
                ], 422);
            }
            if (!$reducing) {
                return response()->json([
                    'message' => 'Only a reduction is allowed on a confirmed order — an increase mints new '
                        . 'serials and material demand, so raise a second order for the extra units.',
                ], 422);
            }
            // Never cut below pieces already worked (the furthest a stage has passed).
            $produced = (int) ($order->tasks()->max('quantity_done') ?? 0);
            if ($newQty < max(1, $produced)) {
                return response()->json([
                    'message' => "Cannot reduce below {$produced} — that many pieces have already been worked.",
                ], 422);
            }
        }

        // Amendments need a real trail: field → {from, to}, not just a list of
        // which keys were touched.
        $before = [];
        foreach (array_keys($validated) as $field) {
            $before[$field] = $order->getAttribute($field);
        }

        $order->update($validated);

        // Material requirements follow the quantity. Only untouched allocation
        // rows are resized — anything already allocated or used is real material
        // in motion and is not silently rewritten.
        if ($quantityChanged) {
            $bom = BillOfMaterial::with('items')
                ->where('product_id', $order->product_id)
                ->where('is_active', true)
                ->first();
            if ($bom) {
                foreach ($bom->items as $bomItem) {
                    MaterialAllocation::where('production_order_id', $order->id)
                        ->where('material_id', $bomItem->material_id)
                        ->where('quantity_allocated', 0)
                        ->where('quantity_used', 0)
                        ->update([
                            'quantity_required' => round($bomItem->quantity * (int) $validated['quantity'], 4),
                        ]);
                }
            }

            // A confirmed order carries one in-production serial per unit. On a
            // reduction, void the surplus (highest-numbered, still in production)
            // so the serial count matches the new quantity.
            if ($reducing) {
                $surplus = \App\Models\ProductSerial::where('production_order_id', $order->id)
                    ->where('status', \App\Models\ProductSerial::IN_PRODUCTION)
                    ->orderByDesc('id')
                    ->limit($origQty - $newQty)  // pre-update qty; update() re-syncs getOriginal
                    ->pluck('id');
                if ($surplus->isNotEmpty()) {
                    \App\Models\ProductSerial::whereIn('id', $surplus)->update([
                        'status' => \App\Models\ProductSerial::CANCELLED,
                        'notes'  => 'Cancelled: order quantity reduced.',
                    ]);
                }
            }
        }

        try {
            $changes = [];
            foreach ($before as $field => $was) {
                $now = $order->getAttribute($field);
                if ($was != $now) {
                    $changes[$field] = ['from' => $was, 'to' => $now];
                }
            }
            ActivityLogService::log('production_order_updated', $order, [
                'order_number' => $order->order_number,
                'changes'      => $changes,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => 'Production order updated.',
            'order'   => $order->fresh(),
        ]);
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/assign
    // Assign tailor(s) to tasks
    // =========================================================================

    public function assign(Request $request, $id)
    {
        $validated = $request->validate([
            'assignments'                  => 'required|array|min:1',
            'assignments.*.task_id'        => 'required|exists:production_tasks,id',
            'assignments.*.tailor_id'      => 'required|exists:users,id',
            'assignments.*.estimated_hours'=> 'nullable|numeric|min:0',
        ]);

        $order = ProductionOrder::with('tasks')->findOrFail($id);

        if ($refusal = $this->floorWorkRefusal($order)) {
            return $refusal;
        }

        DB::beginTransaction();
        try {
            // Re-read the order under a row lock: the status checked above can
            // move (QC submitted, order completed) while this request is in flight.
            if ($refusal = $this->floorWorkRefusal($this->lockOrder($order->id))) {
                DB::rollBack();
                return $refusal;
            }

            foreach ($validated['assignments'] as $a) {
                $task = $order->tasks->firstWhere('id', $a['task_id']);
                if (!$task) continue;

                // Handing a task to someone keeps its state. It used to reset
                // to 'pending', so re-assigning a half-stitched stage threw away
                // its in-progress/completed status while the piece count stayed
                // (audit B10).
                $task->update([
                    'assigned_to'     => $a['tailor_id'],
                    'estimated_hours' => $a['estimated_hours'] ?? $task->estimated_hours,
                ]);
            }

            if ($order->status === 'pending') {
                $order->update(['status' => 'in_progress']);
            }

            DB::commit();

            // Phase 3 - notify each assigned tailor
            try {
                $productName = $order->product?->translations->firstWhere('language_code', 'en')?->name
                    ?? $order->product?->sku ?? "Production #{$order->order_number}";
                $notifiedTailors = [];
                foreach ($validated['assignments'] as $a) {
                    if (!in_array($a['tailor_id'], $notifiedTailors)) {
                        NotificationService::productionAssigned(
                            $order->id,
                            $order->order_number,
                            $productName,
                            $a['tailor_id']
                        );
                        $notifiedTailors[] = $a['tailor_id'];
                    }
                }
                ActivityLogService::log('production_assigned', $order, [
                    'assignments' => collect($validated['assignments'])->map(fn ($a) => [
                        'task_id'   => $a['task_id'],
                        'tailor_id' => $a['tailor_id'],
                    ])->toArray(),
                ]);

                // ── Sync new assignees into the order's context channel ────────
                $orderChannel = Channel::where('context_type', 'production_order')
                    ->where('context_id', $order->id)
                    ->first();
                if ($orderChannel) {
                    $toAdd = collect($notifiedTailors)
                        ->unique()
                        ->mapWithKeys(fn ($uid) => [$uid => ['role' => 'member']])
                        ->toArray();
                    $orderChannel->members()->syncWithoutDetaching($toAdd);
                }

                // Whoever lost their last task on this job leaves its thread.
                ContextChannels::pruneProductionOrder($order->id);

            } catch (\Exception) {}

            return response()->json([
                'message'  => 'Tasks assigned successfully.',
                'order'    => $order->fresh(['tasks.stage', 'tasks.assignedTo:id,first_name,last_name']),
                'workload' => IntelligenceService::tailorWorkloadSnapshot(), // updated after assignment
            ]);
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Assignment failed.');
        }
    }

    // =========================================================================
    // PUT /admin/production-orders/{id}/stage
    // Start, complete, or fail a specific task/stage
    // =========================================================================

    public function updateStage(Request $request, $id)
    {
        $validated = $request->validate([
            'task_id'      => 'required|exists:production_tasks,id',
            'action'       => 'required|in:start,complete,fail,pause',
            'actual_hours' => 'nullable|numeric|min:0',
            'notes'        => 'nullable|string|max:1000',
        ]);

        $order = ProductionOrder::with('tasks.stage')->findOrFail($id);
        $task  = $order->tasks->firstWhere('id', $validated['task_id']);

        if (!$task) {
            return response()->json(['message' => 'Task not found on this production order.'], 404);
        }

        if ($refusal = $this->floorWorkRefusal($order)) {
            return $refusal;
        }

        DB::beginTransaction();
        try {
            // Re-read the order under a row lock: the status checked above can
            // move (QC submitted, order completed) while this request is in flight.
            if ($refusal = $this->floorWorkRefusal($this->lockOrder($order->id))) {
                DB::rollBack();
                return $refusal;
            }
            switch ($validated['action']) {
                case 'start':
                    $task->start();
                    if ($order->started_at === null) {
                        $order->update(['status' => 'in_progress', 'started_at' => now()]);
                    }
                    break;

                case 'complete':
                    $task->complete($validated['actual_hours'] ?? null);
                    if ($validated['notes'] ?? null) $task->update(['notes' => $validated['notes']]);

                    // Check if all tasks done
                    // The whole pipeline, not the caller's view of it.
                    $allDone = ProductionTask::withoutViewerScope()
                        ->where('production_order_id', $order->id)
                        ->where('status', '!=', 'completed')
                        ->doesntExist();
                    if ($allDone) {
                        $order->update(['status' => 'qc_pending']);
                    }
                    break;

                case 'fail':
                    $task->update(['status' => 'failed', 'notes' => $validated['notes'] ?? null]);
                    $order->update(['status' => 'on_hold']);
                    break;

                case 'pause':
                    $task->update(['status' => 'paused']);
                    $order->update(['status' => 'on_hold']);
                    break;
            }

            DB::commit();

            // Phase 3 - notify on stage completion
            try {
                if ($validated['action'] === 'complete') {
                    $productName = $order->product?->translations->firstWhere('language_code', 'en')?->name
                        ?? $order->product?->sku ?? "Order #{$order->order_number}";
                    $stageName = $task->stage?->name ?? "Stage";
                    NotificationService::productionStageCompleted(
                        $order->id,
                        $order->order_number,
                        $stageName,
                        $productName
                    );
                    ActivityLogService::log('production_stage_completed', $order, [
                        'task_id'    => $task->id,
                        'stage_name' => $stageName,
                    ]);
                }
            } catch (\Exception) {}

            return response()->json([
                'message' => 'Stage updated.',
                'order'   => $order->fresh(['tasks.stage', 'tasks.assignedTo:id,first_name,last_name']),
            ]);
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to update stage.');
        }
    }

    // =========================================================================
    // GET/POST /api/v1/admin/production-orders/{id}/material-sourcing
    // =========================================================================

    /**
     * The job's materials and where each stands: reserved in the store, being
     * bought, or still to be decided. No supplier and no price — who we buy
     * from is procurement's to see (owner, 2026-11-19).
     */
    public function materialSourcing($id)
    {
        $order = ProductionOrder::findOrFail($id);

        return response()->json(\App\Services\Production\MaterialSourcing::forOrder($order));
    }

    /**
     * Decide where the job's materials come from — for jobs raised without
     * the choice (a made-to-order line sold at the till), or to change it.
     */
    public function sourceMaterials(Request $request, $id)
    {
        $validated = $request->validate([
            'materials'               => 'required|array|min:1',
            'materials.*.material_id' => 'required|integer|exists:materials,id',
            'materials.*.from_store'  => 'nullable|numeric|min:0|decimal:0,2',
            'materials.*.to_buy'      => 'nullable|numeric|min:0|decimal:0,2',
        ]);

        $order = ProductionOrder::findOrFail($id);

        DB::transaction(function () use ($order, $validated, $request) {
            \App\Services\Production\MaterialSourcing::source($this->lockOrder($order->id), $validated['materials'], $request->user());
        });

        return response()->json(['message' => 'Materials updated.'] + \App\Services\Production\MaterialSourcing::forOrder($order->fresh()));
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/materials
    // Allocate and issue materials to a production order
    // =========================================================================

    public function issueMaterials(Request $request, $id)
    {
        $validated = $request->validate([
            'allocations'                    => 'required|array|min:1',
            'allocations.*.allocation_id'    => 'required|exists:material_allocations,id',
            'allocations.*.quantity'         => 'required|numeric|min:0.001',
        ]);

        $order = ProductionOrder::findOrFail($id);

        if ($refusal = $this->floorWorkRefusal($order)) {
            return $refusal;
        }

        DB::beginTransaction();
        try {
            // Re-read the order under a row lock: the status checked above can
            // move (QC submitted, order completed) while this request is in flight.
            if ($refusal = $this->floorWorkRefusal($this->lockOrder($order->id))) {
                DB::rollBack();
                return $refusal;
            }

            foreach ($validated['allocations'] as $entry) {
                $allocation = MaterialAllocation::with('material.inventory')->findOrFail($entry['allocation_id']);

                if ($allocation->production_order_id !== $order->id) {
                    DB::rollBack();
                    return response()->json(['message' => 'Allocation does not belong to this order.'], 422);
                }

                // Check material stock (from MaterialInventory)
                $stock = MaterialInventory::where('material_id', $allocation->material_id)->sum('quantity_on_hand');
                if ($stock < $entry['quantity']) {
                    DB::rollBack();
                    return response()->json([
                        'message'      => "Insufficient stock for {$allocation->material->name}. Available: {$stock} {$allocation->material->unit_of_measure}",
                        'material_id'  => $allocation->material_id,
                        'available'    => $stock,
                        'requested'    => $entry['quantity'],
                    ], 422);
                }

                // Deduct from material inventory
                MaterialInventory::where('material_id', $allocation->material_id)
                    ->orderBy('id')
                    ->first()
                    ?->decrement('quantity_on_hand', $entry['quantity']);

                // Update allocation
                $allocation->update([
                    'quantity_allocated' => $allocation->quantity_allocated + $entry['quantity'],
                    'allocated_at'       => $allocation->allocated_at ?? now(),
                    'allocated_by'       => $request->user()->id,
                ]);
                // What was held in the store for this job has now left it.
                \App\Services\Production\MaterialSourcing::onIssued($allocation, (float) $entry['quantity']);

                // Record material transaction using the actual schema
                $inventory = MaterialInventory::where('material_id', $allocation->material_id)
                    ->orderBy('id')->first();
                if ($inventory) {
                    $qtyBefore = (float) $inventory->quantity_on_hand;
                    $qtyAfter  = max(0, $qtyBefore - (float) $entry['quantity']);
                    DB::table('material_transactions')->insert([
                        'material_inventory_id' => $inventory->id,
                        'transaction_type'      => 'production_use',
                        'reference_type'        => 'production_order',
                        'reference_id'          => $order->id,
                        'quantity_change'       => -(float) $entry['quantity'],
                        'quantity_before'       => $qtyBefore,
                        'quantity_after'        => $qtyAfter,
                        'notes'                 => "Issued to production order {$order->order_number}",
                        'created_by'            => $request->user()->id,
                        'created_at'            => now(),
                    ]);
                }
            }

            DB::commit();

            try {
                ActivityLogService::log('production_materials_issued', $order, [
                    'order_number'    => $order->order_number,
                    'allocation_count'=> count($validated['allocations']),
                    'allocations'     => array_map(fn($a) => [
                        'allocation_id' => $a['allocation_id'],
                        'quantity'      => $a['quantity'],
                    ], $validated['allocations']),
                ]);
            } catch (\Exception) {}

            return response()->json([
                'message' => 'Materials issued successfully.',
                'order'   => ProductionPayload::forViewer($order->fresh(['materialAllocations.material']), $request->user()),
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to issue materials.');
        }
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/qc
    // Quality control check
    // =========================================================================

    public function qualityCheck(Request $request, $id)
    {
        $validated = $request->validate([
            'passed'          => 'required|boolean',
            'passed_quantity' => 'required|integer|min:0',
            'failed_quantity' => 'nullable|integer|min:0',
            'defect_types'    => 'nullable|array',
            'defect_types.*'  => 'string',
            'notes'           => 'nullable|string|max:2000',
            'images'          => 'nullable|array',
        ]);

        // Only an order the inspector could open (audit B12: any submit_qc
        // holder could inspect any order by id). 404, as the order's own route.
        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);

        if ($order->status !== 'qc_pending') {
            return response()->json(['message' => 'Order must be at QC pending stage.'], 422);
        }

        // The person who sewed it does not pass it (owner's Policy 4): nobody
        // who worked on this order may record its QC — managers and the owner
        // included. "Worked on" is every stage holder past and present, anyone
        // who counted its pieces, and its order-level assignees (OrderMakers).
        // Before the transaction: the refusal is logged and must not roll back
        // with it.
        MakerChecker::assertNotMaker(
            $request->user(),
            'production_qc.submit',
            $order,
            ...OrderMakers::ids($order),
        );

        // Whoever holds a stage now is told the outcome below.
        $makerIds = ProductionTask::withoutViewerScope()
            ->where('production_order_id', $order->id)
            ->whereNotNull('assigned_to')
            ->pluck('assigned_to')
            ->unique()
            ->values()
            ->all();

        DB::beginTransaction();
        try {
            // Two inspectors submitting together must not both record a result.
            if ($this->lockOrder($order->id)?->status !== 'qc_pending') {
                DB::rollBack();
                return response()->json(['message' => 'Order must be at QC pending stage.'], 422);
            }

            $newStatus = $validated['passed'] ? 'qc_passed' : 'qc_failed';

            $order->update([
                'status' => $newStatus,
                'notes'  => $order->notes
                    ? $order->notes . "\n\nQC: " . ($validated['notes'] ?? ($validated['passed'] ? 'Passed' : 'Failed'))
                    : "QC: " . ($validated['notes'] ?? ($validated['passed'] ? 'Passed' : 'Failed')),
            ]);

            // Record QC result
            DB::table('production_quality_checks')->insertOrIgnore([
                'production_order_id' => $order->id,
                'passed'              => $validated['passed'],
                'passed_quantity'     => $validated['passed_quantity'],
                'failed_quantity'     => $validated['failed_quantity'] ?? 0,
                'defect_types'        => json_encode($validated['defect_types'] ?? []),
                'notes'               => $validated['notes'] ?? null,
                'checked_by'          => $request->user()->id,
                'created_at'          => now(),
                'updated_at'          => now(),
            ]);

            DB::commit();

            try {
                ActivityLogService::log('production_quality_check', $order, [
                    'order_number'    => $order->order_number,
                    'passed'          => $validated['passed'],
                    'passed_quantity' => $validated['passed_quantity'],
                    'failed_quantity' => $validated['failed_quantity'] ?? 0,
                    'defect_types'    => $validated['defect_types'] ?? [],
                    'new_status'      => $newStatus,
                ]);
            } catch (\Exception) {}

            try {
                $productName = $order->product?->translations?->first()?->name
                    ?? $order->product?->sku
                    ?? "Product #{$order->product_id}";
                if ($validated['passed']) {
                    NotificationService::productionQcPassed(
                        $order->id,
                        $order->order_number,
                        $productName,
                        (int) $validated['passed_quantity']
                    );
                } else {
                    NotificationService::productionQcFailed(
                        $order->id,
                        $order->order_number,
                        $productName,
                        (int) ($validated['failed_quantity'] ?? 0),
                        $validated['notes'] ?? ''
                    );
                }
                // The people who made it hear the result too — before, a
                // failed garment just sat in the tailor's "Completed" lane.
                NotificationService::productionQcResultForMakers(
                    $order->id,
                    $order->order_number,
                    $productName,
                    (bool) $validated['passed'],
                    $makerIds,
                    $validated['notes'] ?? null,
                );
            } catch (\Exception) {}

            return response()->json([
                'message' => $validated['passed'] ? 'QC passed. Ready to complete.' : 'QC failed. A manager will decide the rework.',
                'order'   => $order->fresh(),
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to record QC.');
        }
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/rework
    // Send a QC-failed order back into production
    // =========================================================================

    /**
     * The way out of qc_failed (audit ST-2). The QC manager chooses where in
     * the process the order goes back — say the Buttons stage — how many
     * pieces that stage must redo, and who redoes it (the same tailor or
     * someone else). Owner's decisions, 7 Oct 2026.
     *
     * Each chosen stage is reopened: pending, its count lowered by the pieces
     * to redo, its finish time cleared. The order returns to in_progress and
     * re-enters QC through the existing all-stages-done hand-off, so nothing
     * is stocked until it passes inspection again. The failed QC record stays
     * as history. A partly passed order is NOT split (stock 9, redo 1): the
     * whole order is reworked and stocked together after the re-inspection.
     *
     * On a colourway (batch) order a stage's count is the sum of its batch
     * counts, so "redo 2 pieces" cannot say which colourway: there the chosen
     * stage is redone in full.
     */
    public function rework(Request $request, $id)
    {
        $validated = $request->validate([
            'reason'               => 'required|string|max:2000',
            'stages'               => 'required|array|min:1',
            'stages.*.task_id'     => 'required|integer|distinct',
            'stages.*.pieces'      => 'nullable|integer|min:1',
            'stages.*.assigned_to' => 'nullable|integer|exists:users,id',
        ]);

        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);

        if ($order->status !== 'qc_failed') {
            return response()->json(['message' => 'Only an order that failed Quality Control can be sent back for rework.'], 422);
        }

        $qty   = max(1, (int) $order->quantity);
        $tasks = ProductionTask::withoutViewerScope()
            ->where('production_order_id', $order->id)
            ->get()
            ->keyBy('id');

        foreach ($validated['stages'] as $i => $s) {
            if (! $tasks->has($s['task_id'])) {
                return response()->json(['message' => 'That stage is not part of this order.', 'errors' => ["stages.{$i}.task_id" => ['Not a stage of this order.']]], 422);
            }
            if (isset($s['pieces']) && $s['pieces'] > $qty) {
                return response()->json(['message' => "Cannot redo more than the order's {$qty} pieces.", 'errors' => ["stages.{$i}.pieces" => ["At most {$qty}."]]], 422);
            }
        }

        $hasBatches = ProductionOrderBatch::where('production_order_id', $order->id)->exists();
        $reopened   = [];

        DB::beginTransaction();
        try {
            // Two managers deciding at once must not both reopen the order.
            if ($this->lockOrder($order->id)?->status !== 'qc_failed') {
                DB::rollBack();
                return response()->json(['message' => 'Only an order that failed Quality Control can be sent back for rework.'], 422);
            }

            foreach ($validated['stages'] as $s) {
                $task   = $tasks[$s['task_id']];
                $pieces = $hasBatches ? $qty : (int) ($s['pieces'] ?? $qty);
                $before = ['status' => $task->status, 'quantity_done' => (int) $task->quantity_done, 'assigned_to' => $task->assigned_to];

                if ($hasBatches) {
                    ProductionTaskBatchProgress::where('production_task_id', $task->id)->update(['quantity_done' => 0]);
                }

                $task->update([
                    'status'        => 'pending',
                    'quantity_done' => max(0, min((int) $task->quantity_done, $qty) - $pieces),
                    'completed_at'  => null,
                    'assigned_to'   => $s['assigned_to'] ?? $task->assigned_to,
                ]);

                $reopened[] = [
                    'task_id'     => $task->id,
                    'stage'       => $task->stage?->name,
                    'pieces'      => $pieces,
                    'assigned_to' => $task->assigned_to,
                    'before'      => $before,
                ];
            }

            $order->update([
                'status' => 'in_progress',
                'notes'  => trim(($order->notes ? $order->notes . "\n\n" : '') . 'Rework: ' . $validated['reason']),
            ]);

            DB::commit();
        } catch (\Throwable $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Could not send the order back for rework.');
        }

        // Record and tell — after the commit, never able to undo it.
        try {
            ActivityLogService::log('production_rework', $order, [
                'order_number' => $order->order_number,
                'reason'       => $validated['reason'],
                'stages'       => $reopened,
            ]);
        } catch (\Throwable) {}

        try {
            $productName = $order->product?->translations?->firstWhere('language_code', 'en')?->name
                ?? $order->product?->sku ?? "Production #{$order->order_number}";
            NotificationService::productionReworkAssigned(
                $order->id,
                $order->order_number,
                $productName,
                collect($reopened)->map(fn ($r) => ['user_id' => $r['assigned_to'], 'stage' => $r['stage'], 'pieces' => $r['pieces']])->all(),
                $validated['reason'],
            );

            // A newly chosen tailor joins the order's chat; whoever lost their
            // last stage on it leaves (the same rule as assigning).
            $orderChannel = Channel::where('context_type', 'production_order')->where('context_id', $order->id)->first();
            if ($orderChannel) {
                $orderChannel->members()->syncWithoutDetaching(
                    collect($reopened)->pluck('assigned_to')->filter()->unique()
                        ->mapWithKeys(fn ($uid) => [$uid => ['role' => 'member']])->toArray()
                );
            }
            ContextChannels::pruneProductionOrder($order->id);
        } catch (\Throwable) {}

        return response()->json([
            'message' => 'Order sent back for rework.',
            'order'   => $order->fresh(['tasks.stage', 'tasks.assignedTo:id,first_name,last_name']),
        ]);
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/complete
    // Mark complete and move to finished goods inventory
    // =========================================================================

    public function complete(Request $request, $id)
    {
        $validated = $request->validate([
            'outlet_id'     => 'nullable|exists:outlets,id',
            'final_quantity'=> 'nullable|integer|min:1',
        ]);

        $order = ProductionOrder::with(['product', 'variant'])->findOrFail($id);

        if ($order->status !== 'qc_passed') {
            return response()->json(['message' => 'Order must pass quality check before completion.'], 422);
        }

        // A customer's garment is held for them at completion and leaves stock
        // when they collect (MtoFulfilment). That needs the order line it was
        // made for; a job that cannot be matched to exactly one line is refused
        // rather than held against a guess.
        $isCustomerJob = MtoFulfilment::isCustomerJob($order);
        $saleLine      = null;
        $sale          = null;
        if ($isCustomerJob) {
            [$saleLine, $lineRefusal] = MtoFulfilment::resolveLine($order);
            if (! $saleLine) {
                return response()->json([
                    'message' => "Cannot complete {$order->order_number}: {$lineRefusal}",
                    'code'    => 'MTO_LINE_UNRESOLVED',
                ], 422);
            }
            $sale = Order::find($order->customer_order_id);
        }

        DB::beginTransaction();
        try {
            // Finished goods enter stock exactly once. The check above ran
            // outside any lock, so a double-click could pass it twice and post
            // two stock-ins; the second request now waits here, then sees
            // 'completed' and stops.
            if ($this->lockOrder($order->id)?->status !== 'qc_passed') {
                DB::rollBack();
                return response()->json(['message' => 'Order must pass quality check before completion.'], 422);
            }

            // And every stage must actually be finished. qc_passed normally
            // implies it, but a status is only a label: anything that set it
            // directly (the legacy Livewire screens can set any status) would
            // otherwise put unfinished garments into stock. The whole
            // pipeline, not the caller's view of it.
            $openStages = ProductionTask::withoutViewerScope()
                ->where('production_order_id', $order->id)
                ->whereNotIn('status', ProductionTask::SATISFIED_STATUSES)
                ->with('stage:id,name')
                ->orderBy('sequence')
                ->get();
            if ($openStages->isNotEmpty()) {
                DB::rollBack();
                $names = $openStages->map(fn ($t) => $t->stage?->name ?? "task #{$t->id}")->implode(', ');
                return response()->json([
                    'message'     => "Cannot add to stock: these stages are not finished - {$names}.",
                    'code'        => 'STAGES_NOT_FINISHED',
                    'open_stages' => $openStages->map(fn ($t) => [
                        'task_id' => $t->id,
                        'stage'   => $t->stage?->name,
                        'status'  => $t->status,
                    ])->values(),
                ], 422);
            }

            $qty       = $validated['final_quantity'] ?? $order->quantity;
            $variantId = $order->product_variant_id
                ?? $saleLine?->product_variant_id
                ?? $order->product->variants()->first()?->id;

            // Where it is stocked. A customer's garment waits at the outlet the
            // order was taken at (owner decision 2) — the request's choice does
            // not apply to it. A stock job goes where staff pick, else its own
            // target / raising outlet, else the warehouse row.
            $stockOutletId = $isCustomerJob
                ? MtoFulfilment::holdOutletId($order, $sale)
                : ($validated['outlet_id'] ?? $order->target_outlet_id ?? $order->outlet_id);

            if (!$variantId) {
                DB::rollBack();
                return response()->json(['message' => 'No product variant found. Please add a variant to the product first.'], 422);
            }

            // Add to InventoryItem (finished goods)
            $inventoryItem = InventoryItem::firstOrCreate(
                [
                    'product_id'         => $order->product_id,
                    'product_variant_id' => $variantId,
                    'outlet_id'          => $stockOutletId,
                ],
                ['quantity_on_hand' => 0, 'quantity_reserved' => 0, 'reorder_point' => 0]
            );

            $inventoryItem->adjustQuantity(
                $qty,
                'production',
                ProductionOrder::class,
                $order->id,
                $request->user()->id
            );

            // Move this order's serials from in_production → in_stock (linked to the
            // finished-goods inventory item), reconciled to the produced quantity.
            ProductSerialService::stockFromProductionOrder(
                $order,
                $inventoryItem->id,
                $stockOutletId,
                $qty,
            );

            $order->update([
                'status'       => 'completed',
                'completed_at' => now(),
                'quantity'     => $qty,
            ]);

            if ($isCustomerJob) {
                MtoFulfilment::link($order, $saleLine);
                // Held for the customer; handed straight over if their order is
                // already complete.
                MtoFulfilment::hold($order, $inventoryItem, (int) $qty, $request->user()->id);
            }

            // Move the customer's order on to processing — only forward, through
            // the same legal transitions as everywhere else (OrderStatusMachine)
            // and with a status-history row. It used to be a raw UPDATE that
            // pulled shipped, delivered, voided or refunded orders back.
            if ($sale && in_array($sale->status, ['pending', 'confirmed'], true)
                && OrderStatusMachine::canTransition($sale->status, 'processing')) {
                $from = $sale->status;
                $sale->update(['status' => 'processing']);
                DB::table('order_status_history')->insert([
                    'order_id'    => $sale->id,
                    'from_status' => $from,
                    'to_status'   => 'processing',
                    'created_by'  => $request->user()->id,
                    'notes'       => "Production order {$order->order_number} completed.",
                    'created_at'  => now(),
                ]);
            }

            DB::commit();

            // Phase 3 - audit log on production completion
            try {
                $productName = $order->product?->translations?->first()?->name ?? $order->product?->sku ?? "Product #{$order->product_id}";
                ActivityLogService::log('production_completed', $order, [
                    'quantity'    => $qty,
                    'variant_id'  => $variantId,
                    'outlet_id'   => $stockOutletId,
                    'held_for'    => $sale?->order_number,
                    'product_name'=> $productName,
                ], "Production order {$order->order_number} completed - {$qty}x {$productName} added to inventory");

                NotificationService::productionOrderCompleted(
                    $order->id,
                    $order->order_number,
                    $productName,
                    $qty
                );
            } catch (\Exception) {}

            return response()->json([
                'message' => $sale
                    ? "Production order {$order->order_number} completed. {$qty} unit(s) held for {$sale->order_number} until the customer collects."
                    : "Production order {$order->order_number} completed. {$qty} unit(s) added to inventory.",
                'order'   => $order->fresh(),
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to complete production order.');
        }
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/cancel
    // =========================================================================

    public function destroy(Request $request, $id)
    {
        $order = ProductionOrder::findOrFail($id);

        if (in_array($order->status, ['in_progress', 'qc_pending', 'qc_passed', 'completed'])) {
            return response()->json(['message' => 'Cannot cancel an order that is in progress or completed.'], 422);
        }

        $reason = $request->input('reason', '');

        $order->update([
            'status' => 'cancelled',
            'notes'  => $reason
                ? (($order->notes ? $order->notes . "\n\n" : '') . "Cancelled: {$reason}")
                : $order->notes,
        ]);

        // Void any serials that were reserved for this cancelled order.
        ProductSerialService::cancelForProductionOrder($order);

        try {
            ActivityLogService::log('production_order_cancelled', $order, [
                'order_number' => $order->order_number,
                'product_id'   => $order->product_id,
                'quantity'     => $order->quantity,
                'reason'       => $reason ?: null,
            ]);
        } catch (\Exception) {}

        try {
            // Tell the tailors holding its stages to stop. This used to call
            // productionOverdue() with too few arguments: an ArgumentCountError
            // (an Error, not an Exception) escaped this catch and turned every
            // cancel of an assigned order into a 500 after it had been saved.
            // Pipeline-wide, so read past the viewer's own-task scope.
            $assignedIds = \App\Models\ProductionTask::withoutViewerScope()
                ->where('production_order_id', $order->id)
                ->whereNotNull('assigned_to')
                ->pluck('assigned_to')
                ->unique()
                ->values()
                ->toArray();

            $productName = $order->product?->translations->firstWhere('language_code', 'en')?->name
                ?? $order->product?->sku ?? "Production #{$order->order_number}";

            NotificationService::productionCancelled(
                $order->id, $order->order_number, $productName, $assignedIds, $reason ?: null
            );
        } catch (\Exception) {}

        return response()->json(['message' => 'Production order cancelled.']);
    }

    /**
     * Hard-DELETE a production order and its children — the privileged version
     * of cancel. Gated by production.delete_order (super_admin bypasses).
     *
     * Children cascade at the DB (tasks, batches, allocations, approvals,
     * assignees, QC, messages); the linked sales-order item is UNLINKED, not
     * deleted (order_items.production_order_id → set null); serials are voided
     * first. A completed order is kept — its stock has already moved, so it is
     * an inventory record, not something to erase.
     */
    public function forceDelete(Request $request, $id)
    {
        $order = ProductionOrder::findOrFail($id);

        if ($order->status === 'completed') {
            return response()->json([
                'message' => 'A completed order cannot be deleted — its stock has already been produced. It stays as a record.',
            ], 422);
        }

        $snapshot = [
            'order_number' => $order->order_number,
            'product_id'   => $order->product_id,
            'quantity'     => $order->quantity,
            'status'       => $order->status,
        ];

        DB::transaction(function () use ($order) {
            // Void serials before the row goes (they key on the order id).
            ProductSerialService::cancelForProductionOrder($order);
            $order->delete(); // FK cascades handle tasks/batches/allocations/…
        });

        try {
            ActivityLogService::log('production_order_deleted', null, array_merge($snapshot, [
                'deleted_by' => $request->user()?->id,
            ]));
        } catch (\Exception) {}

        return response()->json(['message' => 'Production order deleted.']);
    }

    // =========================================================================
    // GET /admin/production-orders/{id}/timeline
    // =========================================================================

    public function timeline($id)
    {
        // Scoped like show() (4D): an order the caller cannot see is a 404,
        // and the payload goes through the same contact/cost redaction.
        $order = ProductionOrder::visibleTo(request()->user())->with([
            'tasks.stage:id,name,slug,sort_order',
            'tasks.assignedTo:id,first_name,last_name',
            'materialAllocations.material:id,name,code,unit_of_measure',
            'createdBy:id,first_name,last_name',
        ])->findOrFail($id);

        $qcResults = DB::table('production_quality_checks')
            ->where('production_order_id', $id)
            ->orderByDesc('created_at')
            ->get();

        return response()->json(\App\Support\ProductionPayload::forViewer([
            'order'      => $order->toArray(),
            'qc_results' => $qcResults,
        ], request()->user()));
    }

    // =========================================================================
    // GET /admin/production-tasks  -- all tasks (admin view)
    // =========================================================================

    public function allTasks(Request $request)
    {
        $query = ProductionTask::with([
            'productionOrder:id,order_number,priority,due_date,status,quantity,product_id,is_customer_order,customer_id,customer_order_id',
            'productionOrder.customer:id,first_name,last_name,phone',
            'productionOrder.customerOrder:id,order_number,customer_id,customer_first_name,customer_last_name,customer_phone',
            'productionOrder.customerOrder.customer:id,first_name,last_name,phone',
            'stage:id,name,slug',
            'assignedTo:id,first_name,last_name',
        ]);

        if ($request->filled('status'))     $query->where('status', $request->status);
        if ($request->filled('tailor_id'))  $query->where('assigned_to', $request->tailor_id);
        if ($request->filled('stage_id'))   $query->where('production_stage_id', $request->stage_id);

        return response()->json(ProductionPayload::forViewer($query->orderByDesc('created_at')->paginate(50), $request->user()));
    }

    // =========================================================================
    // GET /tailor/tasks  -- tailor self-service
    // =========================================================================

    public function myTasks(Request $request)
    {
        $includeCompleted = filter_var($request->query('include_completed', false), FILTER_VALIDATE_BOOLEAN);
        // My Tasks' view of an order: her open work plus her finished stages on
        // every order still in motion, so "Your stages 1/2 done" can count and
        // an order in or back from QC keeps its lane. include_awaiting_qc is
        // the Cycle 3 name, still accepted from a cached console.
        $includeOrderContext = filter_var($request->query('include_order_context', false), FILTER_VALIDATE_BOOLEAN)
            || filter_var($request->query('include_awaiting_qc', false), FILTER_VALIDATE_BOOLEAN);

        $query = ProductionTask::with([
            'batchProgress',
            'productionOrder.batches',
            'productionOrder:id,order_number,priority,due_date,status,quantity,product_id,specifications,notes,measurements,customer_preferences,customer_id,customer_order_id,is_customer_order',
            'productionOrder.product.translations' => fn ($q) => $q->where('language_code', 'en')->select('product_id', 'name'),
            'productionOrder.product.images' => fn ($q) => $q->where('is_primary', true)->select('product_id', 'image_url'),
            'productionOrder.materialAllocations.material:id,name,unit_of_measure',
            'productionOrder.customer:id,first_name,last_name,phone',
            // Route 2/3 of the identity chain: an admin- or auto-raised job never
            // persists customer_id, so without these the tailor's screen (and the
            // appended customer_label) shows nothing for a genuine customer job.
            'productionOrder.customerOrder:id,order_number,customer_id,customer_first_name,customer_last_name,customer_phone',
            'productionOrder.customerOrder.customer:id,first_name,last_name,phone',
            // description = the stage's standing instructions ("Stage notes" in
            // View specs) — it was never selected, so the drawer never showed it.
            'stage:id,name,slug,description',
        ])
        ->where('assigned_to', $request->user()->id)
        // Open work on a cancelled or completed order is not work: cancel
        // never closes the order's tasks, so they sat in the tailor's queue
        // for good and every tap was refused (Tailor View Cycle 2, C2-B8).
        // Finished tasks on such orders stay visible in the history view.
        ->where(fn ($q) => $q
            ->whereNotIn('status', ['pending', 'in_progress', 'paused'])
            ->orWhereHas('productionOrder', fn ($o) => $o->whereNotIn('status', ['cancelled', 'completed'])));

        if ($includeCompleted) {
            // All tasks: active statuses first, then completed, then failed
            $query->orderByRaw("CASE
                WHEN status = 'in_progress' THEN 0
                WHEN status = 'pending'     THEN 1
                WHEN status = 'paused'      THEN 2
                WHEN status = 'completed'   THEN 3
                ELSE 4
            END");
        } elseif ($includeOrderContext) {
            // My Tasks' Active queue: open work, plus her finished stages on
            // orders not yet finished — in work, in QC or sent back from it.
            // Opt-in: Home's top-four list must stay open work only.
            $query->where(fn ($q) => $q
                ->whereIn('status', ['pending', 'in_progress', 'paused'])
                ->orWhereHas('productionOrder', fn ($o) => $o->whereIn('status', [
                    ...ProductionOrder::FLOOR_WORK_STATUSES, 'qc_pending', 'qc_failed',
                ])));
        } else {
            // Active only — exclude completed/failed so Intelligence sort works on the right set
            $query->whereIn('status', ['pending', 'in_progress', 'paused']);
        }

        $tasks = $query->get();

        // ── Lock visibility ──────────────────────────────────────────────────
        // Stages are gated in sequence (see updateTaskStatus). The tailor should
        // SEE "waiting on Stitching" on the card, not discover it as an error
        // after tapping Start. One query for all unfinished predecessor tasks
        // across every order on this list — not a per-task lookup.
        $orderIds = $tasks->pluck('production_order_id')->unique()->values();
        // Unscoped for the same reason as ProductionTask::blockingTask, which
        // this mirrors: the predecessors belong to other benches, so read
        // through the viewer scope this found none and the padlock never
        // rendered. Only the stage NAME reaches the response (#301).
        $openSiblings = ProductionTask::withoutViewerScope()
            ->whereIn('production_order_id', $orderIds)
            ->whereNotNull('sequence')
            ->whereNotIn('status', ProductionTask::SATISFIED_STATUSES)
            ->with('stage:id,name')
            ->get(['id', 'production_order_id', 'production_stage_id', 'sequence', 'status', 'quantity_done'])
            ->groupBy('production_order_id');

        $tasks->each(function ($task) use ($openSiblings) {
            $blocker = null;
            if (!$task->concurrent_allowed && $task->sequence !== null && !$task->started_at) {
                // Flow-aware, mirroring ProductionTask::blockingTask: an earlier
                // stage only blocks while it has no surplus pieces for me.
                $qty = max(1, (int) ($task->productionOrder->quantity ?? 1));
                $earlier = ($openSiblings[$task->production_order_id] ?? collect())
                    ->filter(fn ($s) => $s->sequence !== null && $s->sequence < $task->sequence);
                $minPassed = $qty;
                foreach ($earlier->sortBy('sequence') as $s) {
                    $passed = min((int) $s->quantity_done, $qty);
                    if ($passed <= $minPassed) { $minPassed = $passed; $blocker = $s; }
                }
                if ($minPassed > (int) $task->quantity_done) $blocker = null;
            }
            $task->setAttribute('blocked_by_stage', $blocker?->stage?->name);
        });

        // ── Whole-order progress ─────────────────────────────────────────────
        // A tailor's checklist holds only her own stages, so "2/2 done" could
        // show on an order that was far from finished. Send the ORDER's
        // progress as numbers — never the other benches' tasks, stages or
        // people — from the one formula every surface uses (OrderProgress).
        $progress = \App\Support\OrderProgress::for($tasks->pluck('productionOrder'));
        $tasks->each(fn ($task) => $task->productionOrder?->setAttribute(
            'progress', $progress[$task->production_order_id] ?? null,
        ));

        if ($includeCompleted) {
            // For the history view, keep the DB sort as-is (completed tasks are already at the bottom)
            return response()->json(ProductionPayload::forViewer($tasks, $request->user()));
        }

        // Intelligence #9 — sort active tasks by deadline-miss risk score.
        // Only open tasks are ranked: finished stages sent for context go
        // after them, so they cannot lift an order above where Home ranks it
        // (Home's #1 must stay Focus's #1).
        [$open, $finished] = $tasks->partition(fn ($t) => in_array($t->status, ['pending', 'in_progress', 'paused'], true));
        $sorted = array_merge(IntelligenceService::smartTaskSort($open->values()->toArray()), $finished->values()->toArray());

        // The tailor's own job cards: first name, no contacts, no cost.
        return response()->json(ProductionPayload::forViewer($sorted, $request->user()));
    }

    // =========================================================================
    // PUT /tailor/tasks/{id}/status
    // =========================================================================

    /**
     * Define (or redefine) an order's colourway batches — atomically, as a set.
     *
     * "100 cassocks" is really 10 blue-trim + 10 green-trim + 80 cream: same
     * body, trim decided at production time. Quantities must sum EXACTLY to the
     * order's quantity — a batch set that doesn't add up is the spreadsheet
     * error this feature exists to kill, so it is rejected whole.
     *
     * Redefinition is only allowed while NO piece progress has been recorded:
     * batch counts hang off these rows, and re-slicing a half-counted order
     * would orphan real work. Sending an empty set removes batching entirely
     * (again only before any counting).
     */
    public function saveBatches(Request $request, $id)
    {
        $order = ProductionOrder::visibleTo($request->user())->with('tasks')->findOrFail($id);

        if (in_array($order->status, ['completed', 'cancelled'])) {
            return response()->json(['message' => 'This order is closed.'], 422);
        }

        $validated = $request->validate([
            'batches'               => 'present|array|max:50',
            'batches.*.label'       => 'required|string|max:100',
            'batches.*.quantity'    => 'required|integer|min:1',
            'batches.*.attributes'  => 'nullable|array',
        ]);

        $hasProgress = $order->tasks->sum('quantity_done') > 0;
        if ($hasProgress) {
            return response()->json([
                'message' => 'Piece progress has already been recorded on this order - batches can no longer be redefined. Correct the counts to zero first if you truly need to re-slice.',
            ], 422);
        }

        $sum = collect($validated['batches'])->sum('quantity');
        if (!empty($validated['batches']) && $sum !== (int) $order->quantity) {
            return response()->json([
                'message' => "Batch quantities add up to {$sum}, but this order is for {$order->quantity} pieces - they must match exactly.",
            ], 422);
        }

        DB::transaction(function () use ($order, $validated) {
            // Replace-all must not lose reference photos: a batch that keeps its
            // label keeps its images across a re-slice.
            $imagesByLabel = $order->batches()->pluck('images', 'label');
            $order->batches()->delete();
            foreach ($validated['batches'] as $i => $b) {
                ProductionOrderBatch::create([
                    'production_order_id' => $order->id,
                    'label'               => $b['label'],
                    'attributes'          => $b['attributes'] ?? null,
                    'images'              => $imagesByLabel[$b['label']] ?? null,
                    'quantity'            => $b['quantity'],
                    'sort_order'          => $i,
                ]);
            }
        });

        try {
            ActivityLogService::log('production_batches_defined', $order, [
                'batches' => collect($validated['batches'])->map(fn ($b) => "{$b['label']} ×{$b['quantity']}")->values()->all(),
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => empty($validated['batches']) ? 'Batches removed.' : 'Batches saved.',
            'batches' => $order->batches()->get(),
        ]);
    }

    /**
     * Record piece progress on a stage: "how many have passed through me?"
     *
     * One cumulative number per stage; the distribution across the order is
     * derived, never typed. Two invariants keep the numbers honest, and both
     * name their collision when they refuse:
     *
     *   ceiling — you cannot pass more pieces than every earlier stage has
     *   (you cannot button shirts that were never stitched);
     *   floor   — you cannot correct BELOW what a later stage already consumed.
     *
     * Transitions are automatic: the first counted piece starts the task, the
     * last completes it, and a correction back below the full quantity reopens
     * it. When the final stage completes, the order moves to QC — same as the
     * button-driven path.
     */
    public function updateTaskProgress(Request $request, $id)
    {
        $validated = $request->validate([
            'quantity_done' => 'required|integer|min:0',
            'batch_id'      => 'nullable|integer',
        ]);

        $task = ProductionTask::with(['productionOrder.batches', 'stage:id,name'])->findOrFail($id);

        if ($task->assigned_to !== $request->user()->id
            && !$request->user()->can('production.manage_assignees')) {
            return response()->json(['message' => 'You are not assigned to this task.'], 403);
        }

        $order = $task->productionOrder;

        if ($refusal = $this->floorWorkRefusal($order)) {
            return $refusal;
        }

        // ── Batched orders count per colourway ───────────────────────────────
        // The tailor's number applies to ONE batch (10 blue, 10 green…); the
        // task's own quantity_done becomes the SUM of its batch rows, so every
        // existing consumer — flow gating, completion %, distribution chips,
        // lifecycle — keeps working on the total untouched.
        $batches = $order->batches;
        if ($batches->isNotEmpty()) {
            $batch = $batches->firstWhere('id', (int) ($validated['batch_id'] ?? 0));
            if (!$batch) {
                return response()->json(['message' => 'This order counts per batch - pick which batch you are recording.'], 422);
            }
            return $this->recordBatchProgress($request, $task, $batch, (int) $validated['quantity_done']);
        }

        $qty   = max(1, (int) $order->quantity);
        $newQd = (int) $validated['quantity_done'];

        if ($newQd > $qty) {
            return response()->json(['message' => "This order has {$qty} pieces - you cannot record more than that."], 422);
        }

        // The whole pipeline: the stages before and after mine sit on other
        // benches, and the viewer scope would hide them from a tailor - the
        // ceiling then fell to the order quantity and the floor to zero.
        $siblings = ProductionTask::withoutViewerScope()
            ->where('production_order_id', $order->id)
            ->where('id', '!=', $task->id)
            ->whereNotNull('sequence')
            ->with('stage:id,name')
            ->get();

        if ($task->sequence !== null) {
            // Ceiling: the pipeline can only hand me what every earlier stage
            // has passed. (concurrent_allowed lifts the START gate, not the
            // count — parallel work is counted when pieces genuinely pass.)
            $ceilingTask = null;
            $ceiling     = $qty;
            foreach ($siblings->where('sequence', '<', $task->sequence)->sortBy('sequence') as $prev) {
                $passed = $prev->effectivePassed($qty);
                // <= : on a tie, blame the nearest (latest) stage — the bench
                // the pieces would come from.
                if ($passed <= $ceiling) {
                    $ceiling     = $passed;
                    $ceilingTask = $prev;
                }
            }
            if ($newQd > $ceiling) {
                $name = $ceilingTask?->stage?->name ?? 'an earlier stage';
                return response()->json([
                    'message' => "Only {$ceiling} piece(s) have passed \"{$name}\" - you cannot record {$newQd} here yet.",
                ], 422);
            }

            // Floor: later stages have already consumed these pieces.
            $floorTask = null;
            $floor     = 0;
            foreach ($siblings->where('sequence', '>', $task->sequence)->sortBy('sequence') as $next) {
                $consumed = in_array($next->status, ProductionTask::SATISFIED_STATUSES)
                    ? $qty
                    : (int) $next->quantity_done;
                if ($consumed > $floor) {
                    $floor     = $consumed;
                    $floorTask = $next;
                }
            }
            if ($newQd < $floor) {
                $name = $floorTask?->stage?->name ?? 'a later stage';
                return response()->json([
                    'message' => "\"{$name}\" has already passed {$floor} piece(s) - this stage cannot drop below that.",
                ], 422);
            }
        }

        $before = (int) $task->quantity_done;

        DB::beginTransaction();
        try {
            // Re-read the order under a row lock: the status checked above can
            // move (QC submitted, order completed) while this request is in flight.
            if ($refusal = $this->floorWorkRefusal($this->lockOrder($order->id))) {
                DB::rollBack();
                return $refusal;
            }
            $update = ['quantity_done' => $newQd];

            if ($newQd > 0 && in_array($task->status, ['pending', 'paused'])) {
                $update['status']     = 'in_progress';
                $update['started_at'] = $task->started_at ?? now();
                if (!$order->started_at) {
                    $order->update(['status' => 'in_progress', 'started_at' => now()]);
                }
            }
            if ($newQd === $qty && $task->status !== 'completed') {
                $update['status']       = 'completed';
                $update['completed_at'] = now();
            }
            if ($newQd < $qty && $task->status === 'completed') {
                // Correction reopens the stage - completed was arithmetic, so
                // un-completing is too.
                $update['status']       = 'in_progress';
                $update['completed_at'] = null;
            }

            $task->update($update);

            // Every stage, not just the caller's: a tailor finishing her own
            // stages used to send the whole order to QC. The order is locked
            // and still open (checked above), so this is the one hand-off.
            $allDone = ProductionTask::withoutViewerScope()
                ->where('production_order_id', $order->id)
                ->where('status', '!=', 'completed')
                ->doesntExist();
            if ($allDone) {
                $order->update(['status' => 'qc_pending']);
            }

            DB::commit();
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to record progress.');
        }

        try {
            ActivityLogService::log('production_task_progress', $order, [
                'task_id' => $task->id,
                'stage'   => $task->stage?->name,
                'from'    => $before,
                'to'      => $newQd,
                'of'      => $qty,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => "Progress recorded - {$newQd} of {$qty}.",
            'task'    => $task->fresh(['stage', 'productionOrder:id,order_number,status,quantity']),
        ]);
    }

    /**
     * Attach a reference image to a batch — the fabric, the trim, the finished
     * look. The first image is the batch's thumbnail; all of them are visual
     * reference for the floor. Reuses the app's ImageService (compression +
     * thumbnail), same as product and category images.
     */
    public function uploadBatchImage(Request $request, $id, $batchId)
    {
        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);
        $batch = ProductionOrderBatch::where('production_order_id', $order->id)->findOrFail($batchId);

        $request->validate([
            'image' => 'required|file|mimes:jpg,jpeg,png,webp|max:10240',
        ]);

        $result = app(\App\Services\ImageService::class)
            ->process($request->file('image'), 'production-batches', 'product');

        $images   = $batch->images ?? [];
        $images[] = $result['url'];
        $batch->update(['images' => $images]);

        try {
            ActivityLogService::log('production_batch_image_added', $order, [
                'batch' => $batch->label, 'url' => $result['url'],
            ]);
        } catch (\Exception) {}

        return response()->json(['message' => 'Image added.', 'batch' => $batch->fresh()]);
    }

    /** Remove one reference image from a batch (by its URL). */
    public function deleteBatchImage(Request $request, $id, $batchId)
    {
        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);
        $batch = ProductionOrderBatch::where('production_order_id', $order->id)->findOrFail($batchId);

        $validated = $request->validate(['url' => 'required|string']);

        $images = array_values(array_filter($batch->images ?? [], fn ($u) => $u !== $validated['url']));
        $batch->update(['images' => $images]);

        try {
            app(\App\Services\ImageService::class)->delete($validated['url'], 'public');
        } catch (\Exception) {}

        return response()->json(['message' => 'Image removed.', 'batch' => $batch->fresh()]);
    }

    /**
     * The batched twin of updateTaskProgress: one count, for one colourway.
     *
     * Same pipeline arithmetic, run WITHIN the batch: you cannot button more
     * blue cassocks than were stitched blue, and green's numbers never bleed
     * into blue's. The task's own quantity_done is then recomputed as the sum
     * of its batch rows, so gating, completion %, the distribution chips and
     * the task lifecycle all keep reading the total they always read.
     */
    private function recordBatchProgress(Request $request, ProductionTask $task, ProductionOrderBatch $batch, int $newQd)
    {
        $order    = $task->productionOrder;
        $orderQty = max(1, (int) $order->quantity);
        $batchQty = (int) $batch->quantity;

        if ($newQd > $batchQty) {
            return response()->json([
                'message' => "\"{$batch->label}\" is a batch of {$batchQty} - you cannot record more than that.",
            ], 422);
        }

        // The whole pipeline: the stages before and after mine sit on other
        // benches, and the viewer scope would hide them from a tailor - the
        // ceiling then fell to the order quantity and the floor to zero.
        $siblings = ProductionTask::withoutViewerScope()
            ->where('production_order_id', $order->id)
            ->where('id', '!=', $task->id)
            ->whereNotNull('sequence')
            ->with([
                'stage:id,name',
                'batchProgress' => fn ($q) => $q->where('production_order_batch_id', $batch->id),
            ])
            ->get();

        // What has this sibling passed FOR THIS BATCH? A satisfied stage passed
        // everything, batches included.
        $batchPassed = fn (ProductionTask $t) => in_array($t->status, ProductionTask::SATISFIED_STATUSES)
            ? $batchQty
            : (int) ($t->batchProgress->first()?->quantity_done ?? 0);

        if ($task->sequence !== null) {
            $ceilingTask = null;
            $ceiling     = $batchQty;
            foreach ($siblings->where('sequence', '<', $task->sequence)->sortBy('sequence') as $prev) {
                $passed = $batchPassed($prev);
                if ($passed <= $ceiling) {
                    $ceiling     = $passed;
                    $ceilingTask = $prev;
                }
            }
            if ($newQd > $ceiling) {
                $name = $ceilingTask?->stage?->name ?? 'an earlier stage';
                return response()->json([
                    'message' => "Only {$ceiling} \"{$batch->label}\" piece(s) have passed \"{$name}\" - you cannot record {$newQd} here yet.",
                ], 422);
            }

            $floorTask = null;
            $floor     = 0;
            foreach ($siblings->where('sequence', '>', $task->sequence)->sortBy('sequence') as $next) {
                $consumed = $batchPassed($next);
                if ($consumed > $floor) {
                    $floor     = $consumed;
                    $floorTask = $next;
                }
            }
            if ($newQd < $floor) {
                $name = $floorTask?->stage?->name ?? 'a later stage';
                return response()->json([
                    'message' => "\"{$name}\" has already passed {$floor} \"{$batch->label}\" piece(s) - this stage cannot drop below that.",
                ], 422);
            }
        }

        $beforeTask = (int) $task->quantity_done;

        DB::beginTransaction();
        try {
            // Re-read the order under a row lock: the status checked above can
            // move (QC submitted, order completed) while this request is in flight.
            if ($refusal = $this->floorWorkRefusal($this->lockOrder($order->id))) {
                DB::rollBack();
                return $refusal;
            }
            $row = ProductionTaskBatchProgress::firstOrCreate(
                ['production_task_id' => $task->id, 'production_order_batch_id' => $batch->id],
                ['quantity_done' => 0],
            );
            $beforeBatch = (int) $row->quantity_done;
            $row->update(['quantity_done' => $newQd]);

            // The task total is DERIVED - a sum, never typed.
            $sum    = (int) ProductionTaskBatchProgress::where('production_task_id', $task->id)->sum('quantity_done');
            $update = ['quantity_done' => $sum];

            if ($sum > 0 && in_array($task->status, ['pending', 'paused'])) {
                $update['status']     = 'in_progress';
                $update['started_at'] = $task->started_at ?? now();
                if (!$order->started_at) {
                    $order->update(['status' => 'in_progress', 'started_at' => now()]);
                }
            }
            if ($sum === $orderQty && $task->status !== 'completed') {
                $update['status']       = 'completed';
                $update['completed_at'] = now();
            }
            if ($sum < $orderQty && $task->status === 'completed') {
                $update['status']       = 'in_progress';
                $update['completed_at'] = null;
            }

            $task->update($update);

            // Every stage, not just the caller's: a tailor finishing her own
            // stages used to send the whole order to QC. The order is locked
            // and still open (checked above), so this is the one hand-off.
            $allDone = ProductionTask::withoutViewerScope()
                ->where('production_order_id', $order->id)
                ->where('status', '!=', 'completed')
                ->doesntExist();
            if ($allDone) {
                $order->update(['status' => 'qc_pending']);
            }

            DB::commit();
        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to record progress.');
        }

        try {
            ActivityLogService::log('production_task_progress', $order, [
                'task_id' => $task->id,
                'stage'   => $task->stage?->name,
                'batch'   => $batch->label,
                'from'    => $beforeBatch,
                'to'      => $newQd,
                'of'      => $batchQty,
                'task_from' => $beforeTask,
                'task_to'   => $task->quantity_done,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => "\"{$batch->label}\": {$newQd} of {$batchQty} recorded ({$task->quantity_done} of {$orderQty} overall).",
            'task'    => $task->fresh(['stage', 'batchProgress', 'productionOrder:id,order_number,status,quantity']),
            'batch'   => ['id' => $batch->id, 'label' => $batch->label, 'quantity' => $batchQty, 'quantity_done' => $newQd],
        ]);
    }

    /**
     * Let one stage run in parallel with its predecessors.
     *
     * The default is strictly sequential. But embroidery can genuinely run while
     * stitching is still going — on different pieces that merge later — and that
     * call belongs to the manager running the floor, not to whichever tailor
     * wants to start early. Route-gated by production.manage_assignees (the
     * existing manager-of-production permission), and the grant is stamped onto
     * the task: who unlocked it, and when. Re-lock by passing allow=false — only
     * while the task has not started.
     */
    public function unlockTask(Request $request, $id)
    {
        $validated = $request->validate([
            'allow' => 'nullable|boolean',
            'notes' => 'nullable|string|max:500',
        ]);
        $allow = $validated['allow'] ?? true;

        $task = ProductionTask::with(['stage:id,name', 'productionOrder:id,order_number,status'])->findOrFail($id);

        if ($refusal = $this->floorWorkRefusal($task->productionOrder)) {
            return $refusal;
        }

        if (!$allow && $task->started_at) {
            return response()->json(['message' => 'This stage has already started; it can no longer be re-locked.'], 422);
        }

        $task->update([
            'concurrent_allowed' => $allow,
            'unlocked_by'        => $allow ? $request->user()->id : null,
            'unlocked_at'        => $allow ? now() : null,
        ]);

        try {
            ActivityLogService::log(
                $allow ? 'production_stage_unlocked' : 'production_stage_relocked',
                $task->productionOrder,
                [
                    'task_id' => $task->id,
                    'stage'   => $task->stage?->name,
                    'notes'   => $validated['notes'] ?? null,
                ]
            );
        } catch (\Exception) {}

        return response()->json([
            'message' => $allow
                ? 'Stage unlocked - it may now run in parallel with earlier stages.'
                : 'Stage re-locked to sequential order.',
            'task' => $task->fresh(['stage']),
        ]);
    }

    public function updateTaskStatus(Request $request, $id)
    {
        $validated = $request->validate([
            'action'       => 'required|in:start,complete,pause',
            'actual_hours' => 'nullable|numeric|min:0',
            'notes'        => 'nullable|string|max:500',
        ]);

        $task = ProductionTask::with('productionOrder')->findOrFail($id);

        if ($task->assigned_to !== $request->user()->id
            && !$request->user()->can('production.manage_assignees')) {
            return response()->json(['message' => 'You are not assigned to this task.'], 403);
        }

        if ($refusal = $this->floorWorkRefusal($task->productionOrder)) {
            return $refusal;
        }

        // ── Stage gate ───────────────────────────────────────────────────────
        // Stages run in sequence: you cannot start (or complete a never-started)
        // task while an earlier stage is unfinished. The escape hatch is explicit:
        // a production manager marks the task concurrent_allowed (see unlockTask),
        // and that grant is recorded. There is deliberately no silent admin
        // bypass — the trail is the point.
        if (in_array($validated['action'], ['start', 'complete']) && !$task->started_at) {
            $blocker = $task->blockingTask();
            if ($blocker) {
                $blockerName = $blocker->stage?->name ?? 'an earlier stage';
                return response()->json([
                    'message' => "\"{$blockerName}\" must be completed before this stage can begin. "
                        . 'A production manager can unlock this stage to run them in parallel.',
                    'blocked_by' => [
                        'task_id' => $blocker->id,
                        'stage'   => $blockerName,
                        'status'  => $blocker->status,
                    ],
                ], 422);
            }
        }

        DB::beginTransaction();
        try {
            if ($refusal = $this->floorWorkRefusal($this->lockOrder($task->production_order_id))) {
                DB::rollBack();
                return $refusal;
            }

            switch ($validated['action']) {
                case 'start':
                    $task->start();
                    $order = $task->productionOrder;
                    if (!$order->started_at) {
                        $order->update(['status' => 'in_progress', 'started_at' => now()]);
                    }
                    break;

                case 'complete':
                    $task->complete($validated['actual_hours'] ?? null);
                    if ($validated['notes'] ?? null) $task->update(['notes' => $validated['notes']]);

                    // Check all tasks done
                    $allDone = ProductionTask::withoutViewerScope()
                        ->where('production_order_id', $task->production_order_id)
                        ->where('status', '!=', 'completed')
                        ->doesntExist();

                    if ($allDone) {
                        $task->productionOrder->update(['status' => 'qc_pending']);
                    }
                    break;

                case 'pause':
                    $task->update(['status' => 'paused']);
                    break;
            }

            DB::commit();

            try {
                ActivityLogService::log('production_task_status_updated', $task->productionOrder ?? null, [
                    'task_id'             => $task->id,
                    'production_order_id' => $task->production_order_id,
                    'action'              => $validated['action'],
                    'actual_hours'        => $validated['actual_hours'] ?? null,
                ]);
            } catch (\Exception) {}

            return response()->json([
                'message' => 'Task updated.',
                'task'    => $task->fresh(['stage', 'productionOrder:id,order_number,status']),
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to update task.');
        }
    }

    // =========================================================================
    // GET /tailor/tasks/{id}
    // =========================================================================

    public function taskDetails($id)
    {
        $task = ProductionTask::with([
            'productionOrder:id,order_number,priority,due_date,status,specifications,notes,quantity,product_id',
            'productionOrder.product.translations' => fn ($q) => $q->where('language_code', 'en')->select('product_id', 'name'),
            'productionOrder.product.images' => fn ($q) => $q->where('is_primary', true)->select('product_id', 'image_url'),
            'productionOrder.materialAllocations.material',
            'productionOrder.tasks.stage:id,name,slug',
            'stage:id,name,slug,description',
        ])->findOrFail($id);

        // materialAllocations.material is loaded whole, unit_cost included.
        return response()->json(ProductionPayload::forViewer($task, request()->user()));
    }

    // =========================================================================
    // GET /tailor/tasks/{id}/history
    // Returns a merged timeline of structured timestamps from the task row
    // (assigned, started, completed) plus every activity_log entry that
    // references this task, ordered chronologically oldest→newest.
    // =========================================================================

    public function taskHistory(Request $request, $id)
    {
        $task = ProductionTask::with([
            'assignedTo:id,first_name,last_name',
            'productionOrder:id,order_number',
        ])->findOrFail($id);

        // Guard: tailor can only see their own task history
        if ($task->assigned_to !== $request->user()->id
            && !$request->user()->can('production.manage_assignees')) {
            return response()->json(['message' => 'Forbidden.'], 403);
        }

        $events = collect();

        // ── 1. Synthetic events from the task timestamps ──────────────────────
        $events->push([
            'id'         => 'task_created',
            'event'      => 'assigned',
            'label'      => 'Task Assigned',
            'actor_name' => null,
            'notes'      => null,
            'created_at' => $task->created_at?->toIso8601String(),
        ]);

        if ($task->started_at) {
            $events->push([
                'id'         => 'task_started',
                'event'      => 'started',
                'label'      => 'Task Started',
                'actor_name' => $task->assignedTo
                    ? trim("{$task->assignedTo->first_name} {$task->assignedTo->last_name}")
                    : null,
                'notes'      => null,
                'created_at' => $task->started_at->toIso8601String(),
            ]);
        }

        if ($task->status === 'completed' && $task->completed_at) {
            $events->push([
                'id'         => 'task_completed',
                'event'      => 'completed',
                'label'      => 'Task Completed',
                'actor_name' => $task->assignedTo
                    ? trim("{$task->assignedTo->first_name} {$task->assignedTo->last_name}")
                    : null,
                'notes'      => $task->notes,
                'created_at' => $task->completed_at->toIso8601String(),
            ]);
        }

        // ── 2. Activity log entries referencing this task ─────────────────────
        // A nameless actor falls back to their email only for a viewer who may
        // read staff emails; a tailor sees "Staff member" (Tailor View Cycle 2).
        $nameless = \App\Support\StaffContacts::mayReadEmail(request()->user()) ? "u.email, 'System'" : "CASE WHEN u.id IS NULL THEN 'System' ELSE 'Staff member' END";

        // The logger stores task_id inside the JSON `properties` column.
        $logs = DB::table('activity_log as al')
            ->leftJoin('users as u', 'u.id', '=', 'al.causer_id')
            ->whereRaw("al.properties::jsonb->>'task_id' = ?", [(string) $task->id])
            ->orderBy('al.created_at')
            ->select(
                'al.id',
                'al.event',
                'al.action',
                'al.properties',
                'al.created_at',
                DB::raw("COALESCE(NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), ''), {$nameless}) as actor_name")
            )
            ->get();

        $actionLabels = [
            'production_task_status_updated' => [
                'start'    => 'Task Started',
                'pause'    => 'Task Paused',
                'complete' => 'Task Completed',
            ],
        ];

        foreach ($logs as $log) {
            $props  = $log->properties ? json_decode($log->properties, true) : [];
            $event  = $log->event ?? $log->action ?? '';
            $action = $props['action'] ?? null;

            // Determine a human label
            $label = $actionLabels[$event][$action]
                ?? ucfirst(str_replace(['_', 'production task '], [' ', ''], $event));

            // Skip events whose timestamp is already represented by a synthetic entry
            // (started / completed) to avoid duplicates — activity log may be seconds apart
            $logTime = $log->created_at;
            $isDuplicate = false;
            if ($action === 'start'    && $task->started_at && abs(strtotime($logTime) - $task->started_at->timestamp) < 5)   $isDuplicate = true;
            if ($action === 'complete' && $task->completed_at && abs(strtotime($logTime) - $task->completed_at->timestamp) < 5) $isDuplicate = true;
            if ($isDuplicate) continue;

            $notes = null;
            if (!empty($props['actual_hours'])) {
                $notes = "Logged {$props['actual_hours']}h";
            }

            $events->push([
                'id'         => 'log_' . $log->id,
                'event'      => $event . ($action ? "_{$action}" : ''),
                'label'      => $label,
                'actor_name' => $log->actor_name,
                'notes'      => $notes,
                'created_at' => $logTime,
            ]);
        }

        // Sort chronologically (oldest first) and re-index
        $sorted = $events
            ->filter(fn ($e) => !empty($e['created_at']))
            ->sortBy('created_at')
            ->values();

        return response()->json(['history' => $sorted]);
    }

    // =========================================================================
    // POST /tailor/tasks/{id}/note
    //
    // A tailor's note goes into the order's thread as an ordinary message, so
    // the whole team reads it where they already talk about the job. It used
    // to write to a production_notes table that was never created, looked the
    // TASK id up as an ORDER id, and failed on every save (audit F1/B7).
    // =========================================================================

    public function addTaskNote(Request $request, $id)
    {
        $validated = $request->validate(['note' => 'required|string|max:1000']);

        $task = ProductionTask::with(['stage:id,name', 'productionOrder'])->findOrFail($id);
        $user = $request->user();

        if ($task->assigned_to !== $user->id && !$user->can('production.manage_assignees')) {
            return response()->json(['message' => 'You are not assigned to this task.'], 403);
        }

        $order = $task->productionOrder;
        if ($refusal = $this->floorWorkRefusal($order)) {
            return $refusal;
        }

        $channel = Channel::findOrCreateContext('production_order', $order->id, 'PRD · ' . $order->order_number, $user->id);
        $channel->members()->syncWithoutDetaching([$user->id => ['role' => 'member']]);

        $stage   = $task->stage?->name;
        $message = ChannelPosting::post(
            $channel,
            $user,
            ($stage ? "📝 {$stage} note: " : '📝 Note: ') . $validated['note'],
        );

        try {
            ActivityLogService::log('production_note_added', $order, [
                'task_id'      => $task->id,
                'stage'        => $stage,
                'channel_id'   => $channel->id,
                'message_id'   => $message->id,
                'note_preview' => mb_substr($validated['note'], 0, 80),
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message'    => 'Note added to the order chat.',
            'channel_id' => $channel->id,
        ], 201);
    }

    // =========================================================================
    // Material allocations
    // =========================================================================

    public function allocations(Request $request)
    {
        // Only the allocations of orders this viewer may see (visibleTo): a
        // tailor listed every order's materials (Tailor View Cycle 2, C2-C5).
        $q = MaterialAllocation::with(['productionOrder:id,order_number', 'material:id,name,code,unit_of_measure'])
            ->whereIn('production_order_id', ProductionOrder::query()->visibleTo($request->user())->select('production_orders.id'));
        if ($request->filled('production_order_id')) $q->where('production_order_id', $request->production_order_id);
        return response()->json($q->paginate(50));
    }

    public function allocateMaterials(Request $request, $id)
    {
        return $this->issueMaterials($request, $id);
    }

    public function updateAllocation(Request $request, $id)
    {
        $validated = $request->validate([
            'quantity_required'  => 'sometimes|numeric|min:0',
            'quantity_allocated' => 'sometimes|numeric|min:0',
        ]);
        $allocation = MaterialAllocation::findOrFail($id);
        $allocation->update($validated);
        return response()->json(['message' => 'Allocation updated.', 'allocation' => $allocation->fresh()]);
    }

    public function deleteAllocation($id)
    {
        MaterialAllocation::findOrFail($id)->delete();
        return response()->json(['message' => 'Allocation removed.']);
    }

    // =========================================================================
    // Helper: material requirements from BOM
    // =========================================================================

    private function calculateMaterialRequirements(?BillOfMaterial $bom, int $quantity): array
    {
        if (!$bom) return [];

        return $bom->items->map(function ($item) use ($quantity) {
            $required  = round($item->quantity * $quantity, 4);
            $available = MaterialInventory::where('material_id', $item->material_id)->sum('quantity_on_hand');
            return [
                'material_id'   => $item->material_id,
                'material_name' => $item->material->name,
                'material_code' => $item->material->code,
                'unit'          => $item->unit_of_measure ?? $item->material->unit_of_measure,
                'required'      => $required,
                'available'     => (float) $available,
                'is_short'      => $available < $required,
                'shortage'      => max(0, $required - $available),
            ];
        })->toArray();
    }

    /**
     * The stage an order is at: the one being worked, else the earliest stage
     * (by sequence) not yet satisfied — pending, paused or sent back alike.
     * Looking only for 'in_progress' then 'pending' read a half-made order
     * whose open stage was paused as "Not started". Null once every stage is
     * satisfied.
     */
    private function getCurrentStage(ProductionOrder $order): ?string
    {
        $tasks = $order->tasks;
        if (! $tasks) return null;

        $current = $tasks->firstWhere('status', 'in_progress')
            ?? $tasks
                ->reject(fn ($t) => in_array($t->status, ProductionTask::SATISFIED_STATUSES, true))
                ->sortBy(fn ($t) => [$t->sequence ?? 0, $t->id])
                ->first();

        return $current?->stage?->name;
    }

    private function transformList(array $items): array
    {
        $progress = \App\Support\OrderProgress::for($items);

        return array_map(function ($o) use ($progress) {
            $data = $o->toArray();
            $data['product_name'] = $o->product->translations->first()?->name ?? $o->product->sku;
            $data['progress'] = $progress[$o->id] ?? null;
            $data['completion_percentage'] = $progress[$o->id]['percent'] ?? 0;
            $data['current_stage'] = $this->getCurrentStage($o);
            return $data;
        }, $items);
    }

    // =========================================================================
    // Production task details / reassign (admin)
    // =========================================================================

    public function createTask(Request $request)
    {
        $validated = $request->validate([
            'production_order_id'  => 'required|exists:production_orders,id',
            'production_stage_id'  => 'required|exists:production_stages,id',
            'assigned_to'          => 'nullable|exists:users,id',
            'estimated_hours'      => 'nullable|numeric|min:0',
            'notes'                => 'nullable|string',
        ]);

        if ($refusal = $this->floorWorkRefusal(ProductionOrder::find($validated['production_order_id']))) {
            return $refusal;
        }

        $task = ProductionTask::create($validated + ['status' => 'pending']);
        return response()->json(['task' => $task->load(['stage', 'assignedTo:id,first_name,last_name'])], 201);
    }

    public function updateTaskDetails(Request $request, $id)
    {
        $task = ProductionTask::with('productionOrder')->findOrFail($id);

        if ($refusal = $this->floorWorkRefusal($task->productionOrder)) {
            return $refusal;
        }

        $previousAssignee = $task->assigned_to;
        $task->update($request->validate([
            'assigned_to'     => 'nullable|exists:users,id',
            'estimated_hours' => 'nullable|numeric|min:0',
            'notes'           => 'nullable|string',
        ]));

        if ($task->assigned_to !== $previousAssignee) {
            ContextChannels::pruneProductionOrder($task->production_order_id);
        }

        return response()->json(['task' => $task->fresh(['stage', 'assignedTo:id,first_name,last_name'])]);
    }

    public function deleteTask($id)
    {
        $task = ProductionTask::with('productionOrder')->findOrFail($id);

        if ($refusal = $this->floorWorkRefusal($task->productionOrder)) {
            return $refusal;
        }

        if ($task->status !== 'pending') return response()->json(['message' => 'Only pending tasks can be deleted.'], 422);
        $task->delete();
        ContextChannels::pruneProductionOrder($task->production_order_id);
        return response()->json(['message' => 'Task deleted.']);
    }

    public function reassignTask(Request $request, $id)
    {
        $task = ProductionTask::with('productionOrder')->findOrFail($id);

        if ($refusal = $this->floorWorkRefusal($task->productionOrder)) {
            return $refusal;
        }

        $previousAssignee = $task->assigned_to;
        $newAssignee = $request->validate(['tailor_id' => 'required|exists:users,id'])['tailor_id'];
        $task->update(['assigned_to' => $newAssignee]);

        // The previous tailor leaves the job's thread with the job.
        ContextChannels::pruneProductionOrder($task->production_order_id);

        try {
            ActivityLogService::log('production_task_reassigned', null, [
                'task_id'              => $task->id,
                'production_order_id'  => $task->production_order_id,
                'previous_assignee_id' => $previousAssignee,
                'new_assignee_id'      => $newAssignee,
            ]);
        } catch (\Exception) {}

        return response()->json(['task' => $task->fresh(['assignedTo:id,first_name,last_name'])]);
    }
    // =========================================================================
    // POST /admin/production-orders/{id}/confirm
    //
    // Moves a draft order into the production queue (draft → pending).
    // Creates tasks from active stages, applies auto-assignee rules,
    // sends notifications, and records the payment_received gate approval.
    // For in-house stock orders, payment is not required - managers can
    // call this directly.
    // =========================================================================

    public function confirm(Request $request, $id)
    {
        $order = ProductionOrder::with(['product', 'outlet'])->findOrFail($id);

        if ($order->status !== 'draft') {
            return response()->json(['message' => 'Only draft orders can be confirmed.'], 422);
        }

        // ── Phase 4: Payment Approval Gate ────────────────────────────────────
        // For production orders raised from a customer order, check whether all
        // payments on the linked sales order have been approved.  International
        // orders (USD) may have manual payments (bank_transfer / other) that sit
        // in pending_review until an admin approves them.  We must not start
        // production for those orders until at least the deposit is cleared.
        if ($order->is_customer_order && $order->customer_order_id) {
            $hasPendingApproval = DB::table('payments')
                ->where('order_id', $order->customer_order_id)
                ->where('requires_approval', true)
                ->where('approval_status', 'pending_review')
                ->exists();

            if ($hasPendingApproval) {
                // Allow admins / super_admins to force-override with ?force=1
                $force = filter_var($request->input('force', false), FILTER_VALIDATE_BOOLEAN);
                if (!$force) {
                    // Return rich error so the frontend can show an actionable message
                    $pendingPayments = DB::table('payments')
                        ->where('order_id', $order->customer_order_id)
                        ->where('requires_approval', true)
                        ->where('approval_status', 'pending_review')
                        ->select('id', 'payment_number', 'amount', 'currency_code', 'payment_method')
                        ->get();

                    return response()->json([
                        'message'          => 'Cannot confirm production - the linked customer order has international payments awaiting admin approval.',
                        'reason'           => 'pending_payment_approval',
                        'pending_payments' => $pendingPayments,
                        'tip'              => 'Approve the payments in the Approvals queue, or pass ?force=1 to override (admin only).',
                    ], 422);
                }
            }

            // Also guard: if the linked order has no paid payments at all AND it is
            // an international order, refuse unless forced.
            $linkedOrder = DB::table('orders')
                ->where('id', $order->customer_order_id)
                ->select('currency_code', 'total_amount')
                ->first();

            if ($linkedOrder && $linkedOrder->currency_code === 'USD') {
                $totalPaid = DB::table('payments')
                    ->where('order_id', $order->customer_order_id)
                    ->where('status', 'paid')
                    ->sum(DB::raw(\App\Support\PaymentCredit::grossSql('payments')));

                if ($totalPaid <= 0) {
                    $force = filter_var($request->input('force', false), FILTER_VALIDATE_BOOLEAN);
                    if (!$force) {
                        return response()->json([
                            'message' => 'Cannot confirm production - no confirmed payment exists on this international order yet.',
                            'reason'  => 'no_payment_received',
                            'tip'     => 'Record and approve a payment first, or pass ?force=1 to override (admin only).',
                        ], 422);
                    }
                }
            }
        }
        // ── End gate ──────────────────────────────────────────────────────────

        DB::beginTransaction();
        try {
            // Transition to pending
            $order->update([
                'status'       => 'pending',
                'confirmed_at' => now(),
                'confirmed_by' => $request->user()->id,
            ]);

            // Approved for production → assign a unique serial to every unit so it
            // can be tracked from here through stock, sale and dispatch.
            ProductSerialService::generateForProductionOrder($order);

            // Create production tasks from the product's stage template
            $order->seedTasks();

            // Apply auto-assignee rules
            $this->applyAutoAssignees($order);

            // Record gate approval
            DB::table('production_order_approvals')->insert([
                'production_order_id' => $order->id,
                'gate'                => $order->is_customer_order ? 'payment_received' : 'stock_order_confirmed',
                'approved_by'         => $request->user()->id,
                'notes'               => $request->input('notes'),
                'approved_at'         => now(),
                'created_at'          => now(),
                'updated_at'          => now(),
            ]);

            // Pre-allocate materials if BOM exists (don't block if missing)
            $bom = \App\Models\BillOfMaterial::with('items')
                ->where('product_id', $order->product_id)
                ->where('is_active', true)
                ->first();

            if ($bom) {
                foreach ($bom->items as $bomItem) {
                    $required = round($bomItem->quantity * $order->quantity, 4);
                    MaterialAllocation::firstOrCreate(
                        ['production_order_id' => $order->id, 'material_id' => $bomItem->material_id],
                        [
                            'quantity_required'  => $required,
                            'quantity_allocated' => 0,
                            'quantity_used'      => 0,
                            'quantity_returned'  => 0,
                        ]
                    );
                }
            }

            DB::commit();

            // Phase 3/4 - notify all assignees and audit
            try {
                $productName = $order->product?->translations
                    ->firstWhere('language_code', 'en')?->name
                    ?? $order->product?->sku
                    ?? "Order #{$order->order_number}";

                // Notify each uniquely assigned tailor
                $notifiedTailors = [];
                foreach ($order->fresh(['tasks'])->tasks ?? [] as $task) {
                    if ($task->assigned_to && !in_array($task->assigned_to, $notifiedTailors)) {
                        NotificationService::productionAssigned(
                            $order->id,
                            $order->order_number,
                            $productName,
                            $task->assigned_to
                        );
                        $notifiedTailors[] = $task->assigned_to;
                    }
                }

                ActivityLogService::log('production_confirmed', $order, [
                    'gate'         => $order->is_customer_order ? 'payment_received' : 'stock_order_confirmed',
                    'confirmed_by' => $request->user()->id,
                    'product'      => $productName,
                ]);

                // ── Create (or find) the context channel for this order ────────
                $channel = Channel::findOrCreateContext(
                    'production_order',
                    $order->id,
                    "PRD · {$order->order_number}",
                    $request->user()->id
                );

                // Add confirmer + all assigned tailors as channel members
                $memberIds = collect([$request->user()->id]);
                foreach ($notifiedTailors as $tailorId) {
                    $memberIds->push($tailorId);
                }
                $toAdd = $memberIds->unique()->mapWithKeys(fn ($uid) => [$uid => ['role' => 'member']])->toArray();
                $channel->members()->syncWithoutDetaching($toAdd);

                // Seed the thread with a system message
                \App\Models\ChannelMessage::create([
                    'channel_id' => $channel->id,
                    'user_id'    => null,
                    'type'       => 'system',
                    'body'       => "Production order {$order->order_number} confirmed. {$productName} · Qty {$order->quantity}.",
                ]);

            } catch (\Exception) {}

            return response()->json([
                'message' => 'Production order confirmed and queued.',
                'order'   => $order->fresh(['tasks.stage', 'assignees.user']),
            ]);

        } catch (\Exception $e) {
            DB::rollBack();
            return ServerError::respond($e, 'Failed to confirm order.');
        }
    }

    // =========================================================================
    // GET /admin/production/schedule
    //
    // Returns production schedule visibility data used by the sales team
    // when raising a new order - so they can give customers a realistic ETA.
    // =========================================================================

    public function schedule()
    {
        // The DELIVERY-PROMISE BOARD, and the one deliberate exception to
        // per-viewer narrowing: a clerk promising a completion date needs to
        // see the whole floor's workload — every active job, whose it is and
        // who raised it — or she promises dates the workshop cannot keep.
        // What makes that safe is what the board carries: schedule facts
        // only. No prices, no costs, no contact details.
        //
        // That reason is a clerk's, not a tailor's. A floor worker (shop-floor
        // access and nothing that assigns, confirms or raises work) sees only
        // her own jobs here, as everywhere else (owner decision 5 Oct 2026).
        // Before, the board showed her every customer's job on the floor.
        $user = request()->user();
        $floorWorkerOnly = $user
            && ! $user->hasAnyRole(['admin', 'super_admin'])
            && $user->can('production.worker')
            && ! $user->can('production.manage_assignees')
            && ! $user->can('production.confirm_order')
            && ! $user->can('production.raise_order');

        $active = ProductionOrder::query()
            ->when($floorWorkerOnly, fn ($q) => $q->visibleTo($user))
            ->whereIn('status', ['pending', 'in_progress', 'on_hold', 'qc_pending'])
            ->with([
                'tasks.stage',
                'product:id,sku',
                'product.translations' => fn ($q) => $q
                    ->where('language_code', 'en')->select('product_id', 'name'),
                'createdBy:id,first_name,last_name',
                // Both customer routes, so the customer_label accessor
                // resolves without N+1 (same loading as index).
                'customer:id,first_name,last_name,phone',
                'customerOrder:id,order_number,customer_id,customer_first_name,customer_last_name,customer_phone,customer_email',
                'customerOrder.customer:id,first_name,last_name,phone',
            ])
            ->orderBy('due_date')
            ->get();

        // Open work per stage. A paused stage is still open work on that
        // bench — leaving it out undercounted the queue.
        $openTasks = $active
            ->flatMap(fn ($o) => $o->tasks)
            ->whereIn('status', ['pending', 'in_progress', 'paused']);
        $byStage = $openTasks
            ->groupBy('production_stage_id')
            ->map(fn ($tasks) => $tasks->count());
        // The stage's name for each key above, so the board reads "Stitching",
        // not "Stage 2". Kept beside by_stage so its shape stays id => count.
        $stageNames = $openTasks
            ->mapWithKeys(fn ($t) => [$t->production_stage_id => $t->stage?->name]);

        // Every active order with a due date — including the overdue ones. A
        // promise made while blind to the backlog is the worst promise.
        $progress = \App\Support\OrderProgress::for($active);
        $upcoming = $active
            ->whereNotNull('due_date')
            ->map(function ($o) use ($progress) {

                return [
                    'order_number'              => $o->order_number,
                    'due_date'                  => $o->due_date,
                    'estimated_completion_date' => $o->estimated_completion_date,
                    'status'                    => $o->status,
                    'priority'                  => $o->priority,
                    'product_name'              => $o->product?->translations?->first()?->name
                                                    ?? $o->product?->sku,
                    'quantity'                  => $o->quantity,
                    // A first name for anyone without customers.view — the
                    // board is open to the whole floor.
                    'customer_name'             => request()->user()?->can('customers.view')
                        ? $o->customer_label
                        : ProductionPayload::firstNameOf($o->customer_label),
                    'created_by_name'           => $o->createdBy
                        ? trim("{$o->createdBy->first_name} {$o->createdBy->last_name}")
                        : null,
                    // The one progress figure (OrderProgress), not a stage count.
                    'completion_percentage'     => $progress[$o->id]['percent'] ?? 0,
                ];
            });

        $earliestFree = $active->max('due_date')
            ? \Carbon\Carbon::parse($active->max('due_date'))->addDays(3)->toDateString()
            : now()->addDays(7)->toDateString();

        return response()->json([
            'active_count'   => $active->count(),
            'by_stage'       => $byStage,
            'stage_names'    => $stageNames,
            'upcoming_orders'=> $upcoming->values(),
            'earliest_free_slot' => $earliestFree,
        ]);
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/assignees
    // Add an assignee to a production order
    // =========================================================================

    /**
     * POST /production-orders/{id}/regenerate-tasks — seed the stage tasks an
     * order on the floor is missing (it was confirmed before stages were set
     * up). Delegates to ProductionOrder::seedTasks, the only task seeder, so it
     * is idempotent: existing tasks are kept, only missing stages are added.
     */
    public function regenerateTasks(Request $request, $id)
    {
        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);

        if (!$order->acceptsFloorWork()) {
            return response()->json([
                'message' => 'Tasks are added to orders on the floor (pending, in progress or on hold). This order is ' . str_replace('_', ' ', $order->status) . '.',
            ], 422);
        }

        $before = $order->tasks()->withoutGlobalScopes()->count();
        DB::transaction(fn () => $order->seedTasks());
        $added = $order->tasks()->withoutGlobalScopes()->count() - $before;

        if ($added > 0) {
            ActivityLogService::log('production_tasks_seeded', $order, ['added' => $added],
                "Added {$added} production task(s) to {$order->order_number}");
        }

        return response()->json([
            'message' => $added > 0 ? "Added {$added} task(s) from the active stages." : 'Every active stage already has a task on this order.',
            'added'   => $added,
        ]);
    }

    public function addAssignee(Request $request, $id)
    {
        $validated = $request->validate([
            'user_id'      => 'required|exists:users,id',
            'role_in_order'=> 'nullable|string|max:100',
        ]);

        $order = ProductionOrder::findOrFail($id);

        $assignee = ProductionOrderAssignee::firstOrCreate(
            ['production_order_id' => $order->id, 'user_id' => $validated['user_id']],
            ['role_in_order' => $validated['role_in_order'] ?? 'assignee', 'auto_assigned' => false]
        );

        return response()->json([
            'message'  => 'Assignee added.',
            'assignee' => $assignee->load('user:id,first_name,last_name,email'),
        ], 201);
    }

    // =========================================================================
    // DELETE /admin/production-orders/{orderId}/assignees/{userId}
    // =========================================================================

    public function removeAssignee($orderId, $userId)
    {
        ProductionOrderAssignee::where('production_order_id', $orderId)
            ->where('user_id', $userId)
            ->delete();

        return response()->json(['message' => 'Assignee removed.']);
    }

    // =========================================================================
    // GET /admin/production-orders/{id}/assignees
    // =========================================================================

    public function assignees($id)
    {
        ProductionOrder::visibleTo(request()->user())->findOrFail($id);   // 4D: as show()

        $assignees = ProductionOrderAssignee::with('user:id,first_name,last_name,email')
            ->where('production_order_id', $id)
            ->get();
        \App\Support\StaffContacts::hideEmailsFrom(request()->user(), $assignees->pluck('user'));

        return response()->json($assignees);
    }

    // =========================================================================
    // POST /admin/production-orders/{id}/approvals
    // Record a gate approval sign-off
    // =========================================================================

    public function recordApproval(Request $request, $id)
    {
        $validated = $request->validate([
            'gate'  => 'required|in:payment_received,stock_order_confirmed,production_started,qc_passed,qc_failed,dispatched,delivered',
            'notes' => 'nullable|string|max:1000',
        ]);

        // The same checks as the QC itself (owner decision 5 Oct 2026). Only
        // an order the signer can open, as show().
        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);

        // A QC sign-off must agree with the QC on record, and must not come
        // from someone who worked on the order.
        $qcGateStatuses = ['qc_passed' => ['qc_passed', 'completed'], 'qc_failed' => ['qc_failed']];
        if (isset($qcGateStatuses[$validated['gate']])) {
            if (! in_array($order->status, $qcGateStatuses[$validated['gate']], true)) {
                return response()->json([
                    'message' => 'This sign-off does not match the order\'s Quality Control result.',
                ], 422);
            }
            MakerChecker::assertNotMaker(
                $request->user(),
                'production_qc.submit',
                $order,
                ...OrderMakers::ids($order),
            );
        }

        $approval = DB::table('production_order_approvals')->insertGetId([
            'production_order_id' => $id,
            'gate'                => $validated['gate'],
            'approved_by'         => $request->user()->id,
            'notes'               => $validated['notes'] ?? null,
            'approved_at'         => now(),
            'created_at'          => now(),
            'updated_at'          => now(),
        ]);

        try {
            ActivityLogService::log('production_gate_approved', null, [
                'production_order_id' => $id,
                'gate'                => $validated['gate'],
                'approval_id'         => $approval,
                'notes'               => $validated['notes'] ?? null,
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message'  => 'Gate approval recorded.',
            'approval' => DB::table('production_order_approvals')->find($approval),
        ], 201);
    }

    // =========================================================================
    // GET /admin/production-orders/{id}/approvals
    // =========================================================================

    public function approvalHistory($id)
    {
        ProductionOrder::visibleTo(request()->user())->findOrFail($id);   // 4D: as show()

        $approvals = DB::table('production_order_approvals as a')
            ->join('users as u', 'a.approved_by', '=', 'u.id')
            ->where('a.production_order_id', $id)
            ->orderBy('a.approved_at')
            ->select('a.*', DB::raw("CONCAT(u.first_name, ' ', u.last_name) as approver_name"))
            ->get();

        return response()->json($approvals);
    }

    // =========================================================================
    // Auto-assignee rules CRUD
    //  GET    /admin/production/auto-assignees
    //  POST   /admin/production/auto-assignees
    //  DELETE /admin/production/auto-assignees/{id}
    // =========================================================================

    public function autoAssignees()
    {
        $rules = ProductionAutoAssigneeRule::with('user:id,first_name,last_name,email', 'outlet:id,name')
            ->orderBy('id')
            ->get();
        // Names for everyone with production.view; emails only for those who
        // may list staff accounts (Tailor View Cycle 2).
        \App\Support\StaffContacts::hideEmailsFrom(request()->user(), $rules->pluck('user'));

        return response()->json($rules);
    }

    public function createAutoAssignee(Request $request)
    {
        $validated = $request->validate([
            'user_id'      => 'required|exists:users,id',
            'role_in_order'=> 'nullable|string|max:100',
            'outlet_id'    => 'nullable|exists:outlets,id',
        ]);

        $rule = ProductionAutoAssigneeRule::create([
            'user_id'      => $validated['user_id'],
            'role_in_order'=> $validated['role_in_order'] ?? 'observer',
            'outlet_id'    => $validated['outlet_id'] ?? null,
            'is_active'    => true,
        ]);

        return response()->json([
            'message' => 'Auto-assignee rule created.',
            'rule'    => $rule->load('user:id,first_name,last_name', 'outlet:id,name'),
        ], 201);
    }

    public function deleteAutoAssignee($id)
    {
        ProductionAutoAssigneeRule::findOrFail($id)->delete();
        return response()->json(['message' => 'Auto-assignee rule deleted.']);
    }

    // =========================================================================
    // Private: apply auto-assignee rules to a newly confirmed order
    // =========================================================================

    private function applyAutoAssignees(ProductionOrder $order): void
    {
        $rules = ProductionAutoAssigneeRule::where('is_active', true)
            ->where(fn ($q) => $q
                ->whereNull('outlet_id')
                ->orWhere('outlet_id', $order->outlet_id)
            )
            ->get();

        foreach ($rules as $rule) {
            ProductionOrderAssignee::firstOrCreate(
                ['production_order_id' => $order->id, 'user_id' => $rule->user_id],
                ['role_in_order' => $rule->role_in_order, 'auto_assigned' => true]
            );
        }
    }

    // =========================================================================
    // GET  /admin/production-orders/{id}/messages
    // POST /admin/production-orders/{id}/messages
    // Activity log + chat for a production order
    // =========================================================================

    public function getMessages($id)
    {
        $order = ProductionOrder::visibleTo(request()->user())->findOrFail($id);   // 4D: as show()

        $messages = DB::table('production_order_messages as m')
            ->join('users as u', 'u.id', '=', 'm.user_id')
            ->where('m.production_order_id', $order->id)
            ->orderBy('m.created_at', 'asc')
            ->select([
                'm.id',
                'm.production_order_id',
                'm.type',
                'm.body',
                'm.created_at',
                'u.id as user_id',
                'u.first_name',
                'u.last_name',
            ])
            ->get()
            ->map(fn ($m) => [
                'id'         => $m->id,
                'type'       => $m->type,
                'body'       => $m->body,
                'created_at' => $m->created_at,
                'user'       => [
                    'id'         => $m->user_id,
                    'first_name' => $m->first_name,
                    'last_name'  => $m->last_name,
                    'initials'   => strtoupper(substr($m->first_name, 0, 1) . substr($m->last_name, 0, 1)),
                ],
            ]);

        return response()->json(['messages' => $messages]);
    }

    public function postMessage(Request $request, $id)
    {
        $order = ProductionOrder::visibleTo($request->user())->findOrFail($id);   // 4D: as show()

        $validated = $request->validate([
            'body' => 'required|string|max:2000',
            'type' => 'sometimes|in:message,note',
        ]);

        $messageId = DB::table('production_order_messages')->insertGetId([
            'production_order_id' => $order->id,
            'user_id'             => $request->user()->id,
            'type'                => $validated['type'] ?? 'message',
            'body'                => $validated['body'],
            'created_at'          => now(),
            'updated_at'          => now(),
        ]);

        $message = DB::table('production_order_messages as m')
            ->join('users as u', 'u.id', '=', 'm.user_id')
            ->where('m.id', $messageId)
            ->select(['m.id', 'm.type', 'm.body', 'm.created_at',
                'u.id as user_id', 'u.first_name', 'u.last_name'])
            ->first();

        try {
            ActivityLogService::log('production_message_posted', $order, [
                'production_order_id' => $order->id,
                'order_number'        => $order->order_number,
                'message_id'          => $messageId,
                'type'                => $validated['type'] ?? 'message',
                'body_preview'        => mb_substr($validated['body'], 0, 80),
            ]);
        } catch (\Exception) {}

        return response()->json([
            'message' => [
                'id'         => $message->id,
                'type'       => $message->type,
                'body'       => $message->body,
                'created_at' => $message->created_at,
                'user'       => [
                    'id'         => $message->user_id,
                    'first_name' => $message->first_name,
                    'last_name'  => $message->last_name,
                    'initials'   => strtoupper(substr($message->first_name, 0, 1) . substr($message->last_name, 0, 1)),
                ],
            ],
        ], 201);
    }

    // =========================================================================
    // GET /admin/production-orders/{id}/audit-log
    // =========================================================================

    public function auditLog($id)
    {
        $order = ProductionOrder::visibleTo(request()->user())->findOrFail($id);   // 4D: as show()

        $logs = DB::table('activity_log as al')
            ->leftJoin('users as u', 'u.id', '=', 'al.causer_id')
            ->where('al.subject_type', \App\Models\ProductionOrder::class)
            ->where('al.subject_id', $order->id)
            ->orderBy('al.created_at', 'desc')
            ->select(
                'al.id', 'al.event', 'al.action', 'al.description',
                'al.properties', 'al.ip_address', 'al.created_at',
                DB::raw("COALESCE(NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), ''), u.email, 'System') as actor_name"),
                'u.email as actor_email'
            )
            ->get()
            ->map(function ($log) {
                $labels = [
                    'created'                     => 'Order Created',
                    'production_created'          => 'Order Created',
                    'approved'                    => 'Order Approved',
                    'production_confirmed'        => 'Order Confirmed',
                    'status_changed'              => 'Status Changed',
                    'production_assigned'         => 'Tailor Assigned',
                    'production_stage_completed'  => 'Stage Completed',
                    'production_completed'        => 'Order Completed',
                    'cancelled'                   => 'Order Cancelled',
                    'materials_allocated'         => 'Materials Allocated',
                    'qc_passed'                   => 'QC Passed',
                    'qc_failed'                   => 'QC Failed',
                    'updated'                     => 'Order Updated',
                ];
                $event = $log->event ?? $log->action ?? '';
                return [
                    'id'          => $log->id,
                    'event'       => $event,
                    'label'       => $labels[$event] ?? ucfirst(str_replace('_', ' ', $event)),
                    'description' => $log->description,
                    'properties'  => $log->properties ? json_decode($log->properties, true) : [],
                    'actor_name'  => $log->actor_name,
                    'actor_email' => $log->actor_email,
                    'ip_address'  => $log->ip_address,
                    'created_at'  => $log->created_at,
                ];
            });

        return response()->json(['logs' => $logs]);
    }

}