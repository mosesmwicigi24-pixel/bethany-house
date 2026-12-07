<?php

namespace App\Http\Middleware;

use App\Support\ConnectorToken;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * A connector token (App\Support\ConnectorToken) reaches /api/v1/mcp and
 * nothing else. Sanctum itself does not fence a token by its abilities, so
 * without this the token pasted into Claude would open every route its
 * holder can — and its holder is the owner.
 *
 * The one way past is the connector's OWN read of a report, made inside the
 * /mcp request: it carries a request attribute no caller can set from
 * outside (attributes are not part of an HTTP request), and is a GET.
 */
class ConnectorTokensStayAtTheConnector
{
    public function handle(Request $request, Closure $next): Response
    {
        $token = $request->user('sanctum')?->currentAccessToken();
        $token = $token instanceof \Laravel\Sanctum\PersonalAccessToken ? $token : null;

        if (ConnectorToken::isConnectorOnly($token)) {
            $internal = $request->attributes->get(ConnectorToken::INTERNAL) === true && $request->isMethod('GET');
            if (! $internal && ! $request->is('api/v1/mcp')) {
                return response()->json(['message' => 'This token is for the Claude connector only.'], 403);
            }
        }

        return $next($request);
    }
}
