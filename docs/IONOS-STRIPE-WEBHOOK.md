# IONOS Stripe webhook installation

The PHP endpoint is committed at `/api/stripe-webhook.php`. It is intended for the IONOS PHP hosting environment and does not require the Netlify Functions runtime.

## Install on IONOS

1. Upload `api/stripe-webhook.php` to `/public/api/stripe-webhook.php` (create the `api` folder if needed).
2. Create `/home/www/stripe-config.php` outside the public web root. It must return an array:

   ```php
   <?php
   return [
       'stripe_secret_key' => 'YOUR_STRIPE_SECRET_KEY',
       'stripe_webhook_secret' => 'YOUR_STRIPE_ENDPOINT_SIGNING_SECRET',
       'supabase_url' => 'https://YOUR_PROJECT_REF.supabase.co',
       'supabase_service_role_key' => 'YOUR_SUPABASE_SERVICE_ROLE_KEY',
   ];
   ```

3. Restrict the config file permissions so only the hosting account can read it. Never upload it into `/public`, commit it to Git, or send secret values in chat.
4. In Stripe Workbench / Webhooks, configure the endpoint URL as `https://rentalcomplianceinc.com/api/stripe-webhook.php`.
5. Subscribe to:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
   - `charge.refunded`
6. Copy that endpoint's signing secret into `stripe_webhook_secret` in the private config file.

## Database prerequisite

Apply the accounting migrations from the private Operations Cockpit work before enabling this endpoint, including:

- `20261218200000_service_stripe_accounting_ledger.sql`
- `20261220420000_stripe_refund_fee_ledger.sql`

The endpoint calls existing service-only payment lookup/status RPCs and the service-role ledger functions. It will return HTTP 500 and ask Stripe to retry if a required RPC is missing.

## What it records

- Successful USD Checkout payments: gross payment amount, keyed by Stripe charge ID (or Checkout Session fallback).
- Actual processing fees: retrieved from the Stripe Balance Transaction, recorded as a negative ledger amount, keyed by Balance Transaction ID.
- Partial and full refunds: each actual refund is recorded as a negative ledger amount, keyed by Refund ID. Only a fully refunded charge changes the payment status to refunded.
- Duplicate webhook deliveries are safe because each ledger entry has a unique Stripe source reference.

Stripe payouts are intentionally not posted as deposits yet. Gross payments, refunds, and fees are already represented; adding payout deposits to the same ledger without a Stripe clearing-account model would double-count cash movement.

## Activation checks

Before enabling the Stripe endpoint, verify the PHP runtime has cURL enabled, the endpoint signing secret matches the exact Stripe endpoint, all required database migrations are applied, and Stripe test-mode events produce one payment/fee/refund entry each. Then test live mode with a controlled low-value payment and verify the ledger before directing customers to it.

This installation guide does not claim the endpoint is deployed or active.
