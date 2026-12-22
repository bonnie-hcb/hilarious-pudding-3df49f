<?php
declare(strict_types=1);

/**
 * IONOS Checkout endpoint. Install at /public/api/create-checkout.php.
 * Private configuration: /home/www/stripe-config.php (outside public web root).
 */
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

function respond(int $status, array $body): never {
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_SLASHES);
    exit;
}
function config_values(): array {
    $path = dirname(__DIR__, 2) . '/stripe-config.php';
    $cfg = is_file($path) && is_readable($path) ? require $path : [];
    if (!is_array($cfg)) $cfg = [];
    foreach (['stripe_secret_key','supabase_url','supabase_service_role_key','supabase_anon_key'] as $key) {
        $cfg[$key] = (string)($cfg[$key] ?? '');
    }
    $cfg['supabase_url'] = rtrim($cfg['supabase_url'], '/');
    return $cfg;
}
function request_json(string $url, string $method, array $headers, ?string $body = null): array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => 25,
    ]);
    $raw = curl_exec($ch);
    $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $error = curl_error($ch);
    curl_close($ch);
    if ($raw === false) throw new RuntimeException('Network request failed: ' . $error);
    $decoded = json_decode($raw, true);
    if ($status < 200 || $status >= 300) {
        $message = is_array($decoded) ? ($decoded['message'] ?? $decoded['error_description'] ?? $decoded['error'] ?? 'Remote request failed') : 'Remote request failed';
        throw new RuntimeException((string)$message . ' (HTTP ' . $status . ')');
    }
    return is_array($decoded) ? $decoded : [];
}
function supabase_rpc(array $cfg, string $name, array $args): mixed {
    $key = $cfg['supabase_service_role_key'];
    $result = request_json($cfg['supabase_url'] . '/rest/v1/rpc/' . rawurlencode($name), 'POST', [
        'apikey: ' . $key,
        'Authorization: Bearer ' . $key,
        'Content-Type: application/json',
    ], json_encode($args, JSON_UNESCAPED_SLASHES));
    return $result;
}
function stripe_request(array $cfg, string $method, string $path, array $params = [], ?string $idempotency = null): array {
    $headers = [
        'Authorization: Bearer ' . $cfg['stripe_secret_key'],
        'Stripe-Version: 2024-06-20',
        'Content-Type: application/x-www-form-urlencoded',
    ];
    if ($idempotency !== null) $headers[] = 'Idempotency-Key: ' . $idempotency;
    $body = $method === 'GET' ? null : http_build_query($params, '', '&', PHP_QUERY_RFC3986);
    $url = 'https://api.stripe.com/v1' . $path;
    if ($method === 'GET' && $params) $url .= '?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986);
    return request_json($url, $method, $headers, $body);
}
function valid_uuid(mixed $value): bool {
    return is_string($value) && (bool)preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i', $value);
}
function site_origin(): string {
    $origin = $_SERVER['HTTP_ORIGIN'] ?? '';
    $allowed = ['https://rentalcomplianceinc.com', 'https://www.rentalcomplianceinc.com'];
    return in_array($origin, $allowed, true) ? $origin : 'https://rentalcomplianceinc.com';
}

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    header('Access-Control-Allow-Origin: https://rentalcomplianceinc.com');
    header('Access-Control-Allow-Headers: authorization, content-type');
    header('Access-Control-Allow-Methods: POST, OPTIONS');
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') respond(405, ['error' => 'Method not allowed']);

$cfg = config_values();
if (!$cfg['stripe_secret_key'] || !$cfg['supabase_url'] || !$cfg['supabase_service_role_key'] || !$cfg['supabase_anon_key']) {
    error_log('Rental Compliance checkout: server configuration missing');
    respond(503, [
        'code' => 'PAYMENTS_NOT_CONFIGURED',
        'error' => 'Online payment is not enabled yet. Your order is saved as unpaid and will not be dispatched until payment is received.',
    ]);
}
$authorization = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
if (!preg_match('/^Bearer\s+(.+)$/i', $authorization, $match)) respond(401, ['code' => 'UNAUTHENTICATED', 'error' => 'Please sign in again.']);

try {
    // Validate the caller's Supabase access token before using service-role RPCs.
    $user = request_json($cfg['supabase_url'] . '/auth/v1/user', 'GET', [
        'apikey: ' . $cfg['supabase_anon_key'],
        'Authorization: Bearer ' . trim($match[1]),
    ]);
    if (!valid_uuid($user['id'] ?? null)) respond(401, ['code' => 'UNAUTHENTICATED', 'error' => 'Your session has expired. Please sign in again.']);

    $body = json_decode(file_get_contents('php://input') ?: '', true);
    $orderId = is_array($body) ? ($body['order_id'] ?? null) : null;
    if (!valid_uuid($orderId)) respond(400, ['code' => 'BAD_REQUEST', 'error' => 'A valid order id is required.']);

    try {
        $begin = supabase_rpc($cfg, 'service_begin_checkout', ['p_order' => $orderId, 'p_user' => $user['id']]);
    } catch (Throwable $error) {
        $message = $error->getMessage();
        $map = [
            'ORDER_NOT_FOUND' => [404, 'We could not find that order on your account.'],
            'ORDER_CANCELLED' => [409, 'This order was cancelled and cannot be paid.'],
            'PRICE_NOT_SET' => [409, 'This order does not have a price yet. Please contact Rental Compliance.'],
            'ALREADY_PAID' => [409, 'This order is already paid.'],
            'PAYMENT_PENDING' => [409, 'A payment for this order is already processing.'],
            'NEEDS_REVIEW' => [409, 'This order’s payment is under review. Please contact Rental Compliance.'],
        ];
        foreach ($map as $code => [$status, $friendly]) {
            if (str_contains($message, $code)) respond($status, ['code' => $code, 'error' => $friendly]);
        }
        throw $error;
    }

    if (!empty($begin['reuse']) && !empty($begin['checkout_url'])) {
        respond(200, ['url' => $begin['checkout_url'], 'reused' => true]);
    }
    $amount = (int)($begin['amount_cents'] ?? 0);
    $paymentId = $begin['payment_id'] ?? null;
    if ($amount < 50 || ($begin['currency'] ?? '') !== 'usd' || !valid_uuid($paymentId)) {
        respond(409, ['code' => 'PRICE_NOT_SET', 'error' => 'This order cannot be paid online. Please contact Rental Compliance.']);
    }

    foreach (($begin['stale_session_ids'] ?? []) as $sessionId) {
        if (is_string($sessionId) && str_starts_with($sessionId, 'cs_')) {
            try { stripe_request($cfg, 'POST', '/checkout/sessions/' . rawurlencode($sessionId) . '/expire'); }
            catch (Throwable $ignored) { /* Expiry is best-effort; database state remains authoritative. */ }
        }
    }

    $origin = site_origin();
    $expiresAt = time() + 3600;
    $metadata = ['payment_id' => $paymentId, 'order_id' => $orderId];
    $params = [
        'mode' => 'payment',
        'client_reference_id' => $paymentId,
        'customer_email' => $begin['customer_email'] ?? ($user['email'] ?? ''),
        'line_items' => [[
            'quantity' => 1,
            'price_data' => [
                'currency' => 'usd',
                'unit_amount' => $amount,
                'product_data' => [
                    'name' => substr((string)($begin['description'] ?? 'Habitability inspection'), 0, 250),
                    'description' => substr((string)($begin['property_address'] ?? ''), 0, 250),
                ],
            ],
        ]],
        'metadata' => $metadata,
        'payment_intent_data' => [
            'metadata' => $metadata,
            'description' => 'Inspection order ' . $orderId,
        ],
        'success_url' => $origin . '/orders.html?checkout=success&order=' . rawurlencode($orderId) . '&session_id={CHECKOUT_SESSION_ID}',
        'cancel_url' => $origin . '/orders.html?checkout=cancelled&order=' . rawurlencode($orderId),
        'expires_at' => $expiresAt,
    ];
    $session = stripe_request($cfg, 'POST', '/checkout/sessions', $params, 'rc-checkout-' . $paymentId);
    if (empty($session['id']) || empty($session['url']) || !str_starts_with((string)$session['url'], 'https://checkout.stripe.com/')) {
        throw new RuntimeException('Stripe did not return a valid hosted checkout session.');
    }
    supabase_rpc($cfg, 'service_attach_checkout_session', [
        'p_payment' => $paymentId,
        'p_session_id' => $session['id'],
        'p_url' => $session['url'],
        'p_expires_at' => gmdate('c', (int)($session['expires_at'] ?? $expiresAt)),
        'p_livemode' => (bool)($session['livemode'] ?? false),
    ]);
    respond(200, ['url' => $session['url']]);
} catch (Throwable $error) {
    error_log('Rental Compliance checkout failed: ' . $error->getMessage());
    respond(502, ['code' => 'CHECKOUT_FAILED', 'error' => 'We could not start secure checkout. Please try again in a minute.']);
}
