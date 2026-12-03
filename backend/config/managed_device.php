<?php

// Experimental internal-only foundation. There are no routes, production
// enrollment handlers, or sign-in integrations. Turning this on does not
// install the helper or enable the feature for users.
return [
    'enabled' => false,
    'http_enabled' => false,
    'issuer_key_id' => null,
    'issuer_secret_base64' => null,
    'audience' => 'https://hub.bethanyhouse.co.ke',
];
