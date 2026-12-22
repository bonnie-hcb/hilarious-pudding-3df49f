# IONOS Stripe Checkout endpoint

The public order form posts an existing `order_id` to `/api/create-checkout.php`. This PHP endpoint replaces the Netlify-only checkout route on IONOS.

## Required private configuration

Create `/home/www/stripe-config.php` (outside `/public`) and restrict its file permissions to the hosting account:

```php
<?php
return [
    'stripe_secret_key' => 'YOUR_STRIPE_SECRET_KEY',
    'supabase_url' => 'https://euocsmkbnycmvfatjybl.supabase.co',
    'supabase_anon_key' => 'YOUR_SUPABASE_PUBLISHABLE_KEY',
    'supabase_service_role_key' => 'YOUR_SUPABASE_SERVICE_ROLE_KEY',
];
```

Never put this file in the public web root, commit it, or send secret values in chat. Use Stripe test-mode keys for initial testing. The endpoint validates the caller's Supabase access token, asks the database to create/reuse a payment record for the authenticated customer's order, and uses only the database's stored price. The browser cannot set the charge amount.

## IONOS installation

1. Upload `api/create-checkout.php` to `/public/api/create-checkout.php`.
2. Upload the updated `assets/rc-supabase.js` to `/public/assets/rc-supabase.js`.
3. Confirm PHP 8+ and the cURL extension are enabled.
4. Configure the private file above with Stripe **test-mode** secret key, Supabase URL, publishable key, and service-role key.
5. Test an authenticated order and verify the Stripe Checkout page displays the database amount.

## Webhook dependency

Checkout alone does not mark an order paid. A separate Stripe webhook must verify Stripe's signature and update the payment through the service-only database RPCs. The existing IONOS webhook work is in the companion public-site PR #10 and requires the private refund/fee ledger migration PR #7. Do not direct customers to live checkout until that webhook is installed, the signing secret is configured, and a full test-mode payment is verified.

## Safety

- No card data is collected by this endpoint.
- The order ID is checked against the authenticated user's ID by `service_begin_checkout`.
- Price is loaded from the database, not accepted from the browser.
- Only Stripe-hosted HTTPS Checkout URLs are returned.
- Payment status is not changed by this endpoint; only a verified webhook may confirm payment.
