<?php
declare(strict_types=1);

/**
 * Rental Compliance Inc. — IONOS Stripe webhook endpoint.
 *
 * Install at /public/api/stripe-webhook.php.
 * Keep secrets outside the public web root in /home/www/stripe-config.php:
 *   return [
 *     'stripe_secret_key' => 'sk_live_...',
 *     'stripe_webhook_secret' => 'whsec_...',
 *     'supabase_url' => 'https://PROJECT.supabase.co',
 *     'supabase_service_role_key' => '...',
 *   ];
 *
 * Never place secret values in this file or commit them to Git.
 */

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function reply(int $status, array $body): never {
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_SLASHES);
    exit;
}

function load_config(): array {
    $config = [];
    $candidate = dirname(__DIR__, 2) . '/stripe-config.php';
    if (is_file($candidate) && is_readable($candidate)) {
        $loaded = require $candidate;
        if (is_array($loaded)) $config = $loaded;
    }
    $config['stripe_secret_key'] = $config['stripe_secret_key'] ?? getenv('STRIPE_SECRET_KEY') ?: '';
    $config['stripe_webhook_secret'] = $config['stripe_webhook_secret'] ?? getenv('STRIPE_WEBHOOK_SECRET') ?: '';
    $config['supabase_url'] = rtrim((string)($config['supabase_url'] ?? getenv('SUPABASE_URL') ?: ''), '/');
    $config['supabase_service_role_key'] = $config['supabase_service_role_key'] ?? getenv('SUPABASE_SERVICE_ROLE_KEY') ?: '';
    return $config;
}

function http_json(string $url, string $method, array $headers, ?string $body = null): array {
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
    $data = json_decode($raw, true);
    if ($status < 200 || $status >= 300) {
        $message = is_array($data) ? ($data['message'] ?? $data['error'] ?? 'Remote request failed') : 'Remote request failed';
        throw new RuntimeException($message . ' (HTTP ' . $status . ')');
    }
    return is_array($data) ? $data : [];
}

function supabase_rpc(array $cfg, string $name, array $args): mixed {
    $base = (string)$cfg['supabase_url'];
    $key = (string)$cfg['supabase_service_role_key'];
    if ($base === '' || $key === '') throw new RuntimeException('Supabase server configuration is missing');
    $result = http_json($base . '/rest/v1/rpc/' . rawurlencode($name), 'POST', [
        'apikey: ' . $key,
        'Authorization: Bearer ' . $key,
        'Content-Type: application/json',
    ], json_encode($args, JSON_UNESCAPED_SLASHES));
    return $result;
}

function stripe_get(array $cfg, string $path): array {
    $key = (string)$cfg['stripe_secret_key'];
    if ($key === '') throw new RuntimeException('Stripe server configuration is missing');
    return http_json('https://api.stripe.com/v1' . $path, 'GET', [
        'Authorization: Bearer ' . $key,
        'Stripe-Version: 2024-06-20',
    ]);
}

function verify_stripe_signature(string $payload, string $header, string $secret): bool {
    $timestamp = null;
    $signatures = [];
    foreach (explode(',', $header) as $part) {
        $pair = explode('=', trim($part), 2);
        if (count($pair) !== 2) continue;
        if ($pair[0] === 't') $timestamp = $pair[1];
        if ($pair[0] === 'v1') $signatures[] = $pair[1];
    }
    if (!$timestamp || !$signatures || !ctype_digit((string)$timestamp)) return false;
    if (abs(time() - (int)$timestamp) > 300) return false;
    $expected = hash_hmac('sha256', $timestamp . '.' . $payload, $secret);
    foreach ($signatures as $signature) {
        if (hash_equals($expected, $signature)) return true;
    }
    return false;
}

function uuid_or_null(mixed $value): ?string {
    if (!is_string($value)) return null;
    return preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $value) ? $value : null;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') reply(405, ['error' => 'Method not allowed']);

$cfg = load_config();
if (empty($cfg['stripe_secret_key']) || empty($cfg['stripe_webhook_secret']) ||
    empty($cfg['supabase_url']) || empty($cfg['supabase_service_role_key'])) {
    error_log('Rental Compliance Stripe webhook: server configuration missing');
    reply(503, ['error' => 'Webhook not configured']);
}

$payload = file_get_contents('php://input');
$signature = $_SERVER['HTTP_STRIPE_SIGNATURE'] ?? '';
if (!is_string($payload) || $payload === '' || !verify_stripe_signature($payload, $signature, (string)$cfg['stripe_webhook_secret'])) {
    reply(400, ['error' => 'Invalid Stripe signature']);
}

$event = json_decode($payload, true);
if (!is_array($event) || empty($event['id']) || empty($event['type'])) reply(400, ['error' => 'Invalid event payload']);

try {
    $type = (string)$event['type'];
    $object = $event['data']['object'] ?? [];
    $outcome = 'ignored';

    // Re-use the existing server-side payment lookup and forward-only payment-state RPCs.
    if (str_starts_with($type, 'checkout.session.') && is_array($object) && ($object['mode'] ?? '') === 'payment') {
        $paymentId = uuid_or_null($object['metadata']['payment_id'] ?? $object['client_reference_id'] ?? null);
        $payment = supabase_rpc($cfg, 'service_find_payment', [
            'p_payment' => $paymentId,
            'p_session' => is_string($object['id'] ?? null) ? $object['id'] : null,
            'p_intent' => null,
        ]);
        if (is_array($payment) && !empty($payment['id'])) {
            $intent = $object['payment_intent'] ?? null;
            if (is_array($intent)) $intent = $intent['id'] ?? null;
            $target = match ($type) {
                'checkout.session.completed' => (($object['payment_status'] ?? '') === 'paid' ? 'succeeded' : 'pending'),
                'checkout.session.async_payment_succeeded' => 'succeeded',
                'checkout.session.async_payment_failed' => 'failed',
                'checkout.session.expired' => 'expired',
                default => null,
            };
            if ($target !== null) {
                $details = [];
                if ($target === 'succeeded') {
                    if (($object['currency'] ?? '') !== 'usd' || ($object['payment_status'] ?? '') !== 'paid') {
                        throw new RuntimeException('Successful checkout did not confirm a paid USD session');
                    }
                    $details['amount_received_cents'] = (int)($object['amount_total'] ?? 0);
                }
                if (is_string($intent) && $intent !== '') $details['payment_intent_id'] = $intent;
                supabase_rpc($cfg, 'service_apply_payment_status', [
                    'p_payment' => $payment['id'],
                    'p_status' => $target,
                    'p_details' => (object)$details,
                ]);

                // Record the verified gross payment once. The SQL function protects
                // against webhook retries using Stripe's stable charge/payment reference.
                if ($target === 'succeeded') {
                    $chargeId = null;
                    if (is_string($intent) && $intent !== '') {
                        $pi = stripe_get($cfg, '/payment_intents/' . rawurlencode($intent) . '?expand[]=latest_charge');
                        $latestCharge = $pi['latest_charge'] ?? null;
                        $chargeId = is_array($latestCharge) ? ($latestCharge['id'] ?? null) : $latestCharge;
                    }
                    $reference = is_string($chargeId) && $chargeId !== '' ? $chargeId : (string)$object['id'];
                    supabase_rpc($cfg, 'service_record_stripe_payment_ledger', [
                        'p_order_id' => $payment['order_id'],
                        'p_amount_cents' => (int)($object['amount_total'] ?? 0),
                        'p_currency' => (string)($object['currency'] ?? ''),
                        'p_occurred_at' => gmdate('c', (int)($event['created'] ?? time())),
                        'p_source_reference' => $reference,
                        'p_event_id' => (string)$event['id'],
                    ]);
                }
                $outcome = 'processed';
            }
        }
    }

    // Refund state is reflected in the payment record. Detailed refund and fee
    // ledger entries are deliberately handled by the dedicated accounting RPC.
    if ($type === 'charge.refunded' && is_array($object)) {
        $intent = $object['payment_intent'] ?? null;
        if (is_array($intent)) $intent = $intent['id'] ?? null;
        if (is_string($intent) && $intent !== '') {
            $payment = supabase_rpc($cfg, 'service_find_payment', [
                'p_payment' => null, 'p_session' => null, 'p_intent' => $intent,
            ]);
            if (is_array($payment) && !empty($payment['id'])) {
                supabase_rpc($cfg, 'service_apply_payment_status', [
                    'p_payment' => $payment['id'], 'p_status' => 'refunded', 'p_details' => (object)[],
                ]);
                $outcome = 'processed';
            }
        }
    }

    // Idempotency for gross payments is enforced by the ledger unique key. Stripe
    // retries receive 200 after a successfully handled event.
    reply(200, ['received' => true, 'status' => $outcome, 'event_id' => $event['id']]);
} catch (Throwable $error) {
    error_log('Rental Compliance Stripe webhook processing failed: ' . $error->getMessage());
    reply(500, ['error' => 'Processing failed; Stripe should retry']);
}
