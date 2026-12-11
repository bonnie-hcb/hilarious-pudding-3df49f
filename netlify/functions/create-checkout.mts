// POST /api/create-checkout  { order_id }
// Authorization: Bearer <Supabase access token of the landlord who created the order>
//
// Creates (or reuses) a Stripe Checkout Session for an existing, unpaid order.
// The amount always comes from the database (inspection_packages price copied onto the
// order by a trigger) — never from the browser. Payment is only ever marked as paid by
// the verified Stripe webhook (stripe-webhook.mts).
import { HttpError, settings, isUuid, json, rpc, safeOrigin, stripe, verifyUser } from '../lib/server.mts'

const ERROR_MAP: Record<string, [number, string]> = {
  ORDER_NOT_FOUND: [404, 'We could not find that order on your account.'],
  ORDER_CANCELLED: [409, 'This order was cancelled and cannot be paid.'],
  PRICE_NOT_SET: [409, 'This order does not have a price yet. Please contact Rental Compliance.'],
  ALREADY_PAID: [409, 'This order is already paid.'],
  PAYMENT_PENDING: [409, 'A payment for this order is already processing.'],
  NEEDS_REVIEW: [409, 'This order’s payment is under review. Please contact Rental Compliance.'],
}

export default async (req: Request) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' })

  const cfg = settings()
  if (!cfg.supabaseUrl || !cfg.serviceKey || !cfg.stripeKey) {
    return json(503, {
      code: 'PAYMENTS_NOT_CONFIGURED',
      error: 'Online payment is not enabled yet. Your order is saved as unpaid and will not be dispatched until payment is received.',
    })
  }

  try {
    const user = await verifyUser(req)
    const body = await req.json().catch(() => ({}))
    const orderId = body?.order_id
    if (!isUuid(orderId)) throw new HttpError(400, 'BAD_REQUEST', 'A valid order id is required.')

    let begin: any
    try {
      begin = await rpc('service_begin_checkout', { p_order: orderId, p_user: user.id })
    } catch (e: any) {
      const code = Object.keys(ERROR_MAP).find((k) => String(e?.message || '').includes(k))
      if (code) throw new HttpError(ERROR_MAP[code][0], code, ERROR_MAP[code][1])
      throw e
    }

    if (begin?.reuse && begin.checkout_url) {
      return json(200, { url: begin.checkout_url, reused: true })
    }

    const amount = Number(begin?.amount_cents)
    if (!Number.isInteger(amount) || amount < 50 || begin?.currency !== 'usd' || !isUuid(begin?.payment_id)) {
      throw new HttpError(409, 'PRICE_NOT_SET', 'This order cannot be paid online. Please contact Rental Compliance.')
    }

    // Expire superseded open sessions so an older link cannot be paid as well.
    for (const sid of (begin.stale_session_ids || []) as string[]) {
      if (typeof sid === 'string' && sid.startsWith('cs_')) {
        await stripe('POST', `/checkout/sessions/${encodeURIComponent(sid)}/expire`).catch(() => {})
      }
    }

    const origin = safeOrigin(req)
    const expiresAt = Math.floor(Date.now() / 1000) + 60 * 60 // 1 hour
    const metadata = { payment_id: begin.payment_id, order_id: begin.order_id }

    const session = await stripe(
      'POST',
      '/checkout/sessions',
      {
        mode: 'payment',
        client_reference_id: begin.payment_id,
        customer_email: begin.customer_email || user.email || undefined,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: amount,
              product_data: {
                name: String(begin.description || 'Habitability inspection').slice(0, 250),
                description: begin.property_address ? String(begin.property_address).slice(0, 250) : undefined,
              },
            },
          },
        ],
        metadata,
        payment_intent_data: { metadata, description: `Inspection order ${begin.order_id}` },
        success_url: `${origin}/orders.html?checkout=success&order=${begin.order_id}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/orders.html?checkout=cancelled&order=${begin.order_id}`,
        expires_at: expiresAt,
      },
      `rc-checkout-${begin.payment_id}`,
    )

    await rpc('service_attach_checkout_session', {
      p_payment: begin.payment_id,
      p_session_id: session.id,
      p_url: session.url,
      p_expires_at: new Date((session.expires_at || expiresAt) * 1000).toISOString(),
      p_livemode: !!session.livemode,
    })

    return json(200, { url: session.url })
  } catch (e: any) {
    if (e instanceof HttpError) return json(e.status, { code: e.code, error: e.message })
    console.error('create-checkout failed:', e?.message || e)
    return json(502, { code: 'CHECKOUT_FAILED', error: 'We could not start secure checkout. Please try again in a minute.' })
  }
}

export const config = { path: '/api/create-checkout', method: 'POST' }
