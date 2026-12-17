<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\SoftDeletes;

class Customer extends Model
{
    use HasFactory, SoftDeletes;

    protected $fillable = [
        'user_id',
        'customer_number',
        'first_name',
        'last_name',
        'email',
        'phone',
        'date_of_birth',
        'gender',
        'company',
        'tax_id',
        'customer_type',
        'preferred_language',
        'preferred_currency',
        'credit_limit',
        'outstanding_balance',
        'loyalty_points',
        'status',
        'notes',
        'last_purchase_at',
        'wa_marketing_opt_out',
    ];

    protected $casts = [
        'date_of_birth' => 'date',
        'credit_limit' => 'decimal:2',
        'outstanding_balance' => 'decimal:2',
        'loyalty_points' => 'integer',
        'last_purchase_at' => 'datetime',
        'deleted_at' => 'datetime',
        'wa_marketing_opt_out' => 'boolean',
    ];

    public function setPhoneAttribute(?string $value): void
    {
        $this->attributes['phone'] = \App\Support\Phone::forStorage($value);
    }

    protected static function boot()
    {
        parent::boot();

        static::creating(function ($customer) {
            if (empty($customer->customer_number)) {
                $customer->customer_number = 'CUST-' . date('Ymd') . '-' . str_pad(static::whereDate('created_at', today())->count() + 1, 5, '0', STR_PAD_LEFT);
            }
            // Email is NOT NULL in the DB but is optional in the UI.
            // Generate a placeholder so walk-in / POS customers without an
            // email address can still be created without a schema change.
            if (empty($customer->email)) {
                $customer->email = 'noemail+' . ($customer->customer_number ?? \Illuminate\Support\Str::random(8)) . '@placeholder.local';
            }
            // last_name is NOT NULL in the DB but is optional in the UI -
            // same situation as email above. Walk-in POS customers are
            // often created with only a first name and phone number, which
            // previously threw SQLSTATE[23502] (not-null violation) on
            // every such sale, regardless of the cashier's role/permissions.
            // PosController's three Customer::create() call sites already
            // pass '' defensively, but this guard protects every other
            // creation path too (admin Customers page, customer
            // quick-create, imports, etc.) without a schema change.
            if (is_null($customer->last_name)) {
                $customer->last_name = '';
            }
        });
    }

    /**
     * Relationships
     */
    public function user()
    {
        return $this->belongsTo(User::class);
    }

    public function addresses()
    {
        return $this->hasMany(Address::class);
    }

    public function orders()
    {
        return $this->hasMany(Order::class, 'customer_id');
    }

    public function carts()
    {
        return $this->hasMany(Cart::class);
    }

    /**
     * Scopes
     */
    /**
     * Customers this staff member may open (Phase 4A, plan §8).
     *
     *   All     every customer
     *   Outlet  (outlet manager) a customer with an order or a production
     *           order at one of their outlets, or first taken on there
     *           (created_outlet_id). Orders link through customer_id, and
     *           through user_id for web accounts — the same two arms the
     *           customer profile counts history by.
     *   Own     (cashier) record-specific: the customer on a sale of HERS that
     *           is still open — in progress, or with money still owed. The
     *           till finds other people through the autocomplete
     *           (PosController::searchCustomers), never through this list.
     *   None    nobody.
     *
     * Customer is deliberately NOT a Restricted model: storefront checkout,
     * merges, Neema and the webhooks read customers outside any staff view,
     * and a global scope would narrow them silently.
     */
    public function scopeVisibleTo($query, ?\App\Models\User $user, string $permission = 'customers.view')
    {
        $scope = \App\Services\DataScopeResolver::for($user, $permission);

        return match ($scope) {
            \App\Enums\DataScope::All    => $query,
            \App\Enums\DataScope::None   => $query->whereRaw('1 = 0'),
            \App\Enums\DataScope::Outlet => $query->atOutlets(\App\Services\DataScopeResolver::outletIds($user)),
            \App\Enums\DataScope::Own    => $query->whereExists(fn ($o) => $o->selectRaw('1')->from('orders')
                ->whereColumn('orders.customer_id', 'customers.id')
                ->whereIn('orders.created_by', $user->teamIds())
                ->whereNotIn('orders.status', \App\Models\Order::DEAD_STATUSES)
                ->where(fn ($w) => $w->where('orders.status', 'pending')
                    ->orWhereNull('orders.payment_status')
                    ->orWhereNotIn('orders.payment_status', ['paid']))),
        };
    }

    /**
     * Customers belonging to these outlets: an order or a production order
     * there, or first taken on there. An empty list matches nobody.
     *
     * @param  int[]  $outlets
     */
    public function scopeAtOutlets($query, array $outlets)
    {
        return $query->where(function ($q) use ($outlets) {
            $q->whereIn('customers.created_outlet_id', $outlets)
              ->orWhereExists(fn ($o) => $o->selectRaw('1')->from('orders')
                  ->whereIn('orders.outlet_id', $outlets)
                  ->where(fn ($w) => $w->whereColumn('orders.customer_id', 'customers.id')
                      ->orWhere(fn ($u) => $u->whereNotNull('customers.user_id')
                          ->whereColumn('orders.user_id', 'customers.user_id'))))
              ->orWhereExists(fn ($p) => $p->selectRaw('1')->from('production_orders')
                  ->whereIn('production_orders.outlet_id', $outlets)
                  ->whereColumn('production_orders.customer_id', 'customers.id'));
        });
    }

    /**
     * Who the till's autocomplete may match for this user (Phase 4A): the
     * customers of the outlets they work at — for a cashier too, whose
     * customer RECORDS are only the one on her open sale, but who must find
     * a returning customer to attach. Unbounded roles search everyone.
     */
    public function scopeSearchableBy($query, ?\App\Models\User $user)
    {
        $outlets = \App\Services\DataScopeResolver::outletIdsForUnowned($user, 'customers.view');

        return $outlets === null ? $query : $query->atOutlets($outlets);
    }

    public function scopeActive($query)
    {
        return $query->where('status', 'active');
    }

    public function scopeInactive($query)
    {
        return $query->where('status', 'inactive');
    }

    public function scopeBlocked($query)
    {
        return $query->where('status', 'blocked');
    }

    public function scopeIndividual($query)
    {
        return $query->where('customer_type', 'individual');
    }

    public function scopeBusiness($query)
    {
        return $query->where('customer_type', 'business');
    }

    public function scopeWithOutstanding($query)
    {
        return $query->where('outstanding_balance', '>', 0);
    }

    /**
     * Accessors
     */
    public function getFullNameAttribute()
    {
        return trim($this->first_name . ' ' . $this->last_name);
    }

    public function getAvailableCreditAttribute()
    {
        return max(0, $this->credit_limit - $this->outstanding_balance);
    }

    /**
     * Helper methods
     */
    public function hasAvailableCredit($amount)
    {
        return $this->available_credit >= $amount;
    }

    public function addLoyaltyPoints($points)
    {
        $this->increment('loyalty_points', $points);
        return $this;
    }

    public function redeemLoyaltyPoints($points)
    {
        if ($this->loyalty_points < $points) {
            throw new \Exception('Insufficient loyalty points');
        }

        $this->decrement('loyalty_points', $points);
        return $this;
    }

    public function addToOutstandingBalance($amount)
    {
        $this->increment('outstanding_balance', $amount);
        return $this;
    }

    public function deductFromOutstandingBalance($amount)
    {
        $this->decrement('outstanding_balance', $amount);
        return $this;
    }

    /** What this customer has spent: recognised orders, in KES at each order's reporting rate (Step 5). */
    public function getTotalPurchaseAmount($startDate = null, $endDate = null)
    {
        $query = $this->orders()->recognised()
            ->whereRaw(\App\Support\ReportingCurrency::convertibleFilter('orders.currency_code'));

        if ($startDate) {
            $query->where('orders.created_at', '>=', $startDate);
        }

        if ($endDate) {
            $query->where('orders.created_at', '<=', $endDate);
        }

        return (float) $query->selectRaw('COALESCE(SUM(' . \App\Support\ReportingCurrency::kes('orders.total_amount', 'orders.currency_code') . '), 0) AS v')->value('v');
    }

    public function getTotalOrders()
    {
        return $this->orders()->count();
    }

    public function getAverageOrderValue()
    {
        $recognised = $this->orders()->recognised()
            ->whereRaw(\App\Support\ReportingCurrency::convertibleFilter('orders.currency_code'))->count();

        if ($recognised === 0) {
            return 0;
        }

        return $this->getTotalPurchaseAmount() / $recognised;
    }

    public function updateLastPurchaseDate()
    {
        $this->update(['last_purchase_at' => now()]);
        return $this;
    }
}