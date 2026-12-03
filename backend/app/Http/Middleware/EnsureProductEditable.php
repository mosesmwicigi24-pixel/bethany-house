<?php

namespace App\Http\Middleware;

use App\Models\Product;
use App\Support\ProductEditGate;
use Closure;
use Illuminate\Http\Request;

/**
 * Every route that writes to ONE product asks ProductEditGate first — the
 * form, photos, video, variants, measurement sheets. On the route, not in
 * each controller method, so a new write route inherits it by being listed.
 */
class EnsureProductEditable
{
    public function handle(Request $request, Closure $next)
    {
        $id = $request->route('productId') ?? $request->route('id');
        $product = $id !== null ? Product::find($id) : null;
        if ($product) {
            ProductEditGate::assertMayEdit($request->user(), $product);
        }

        return $next($request);
    }
}
