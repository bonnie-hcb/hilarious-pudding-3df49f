// POST /api/stripe-webhook — Stripe sends signed events here.
//
// Security model:
//  * The raw body is verified against STRIPE_WEBHOOK_SECRET (HMAC-SHA256, 5 minute tolerance).
//  * Each event id is claimed once in stripe_webhook_events (idempotent; retries of an event
//    that errored are re-processed, processed/ignored events are skipped).
//  * service_apply_payment_status only allows forward state transitions and marks the order
//    "paid" only when the amount received equals the order price; otherwise "needs_review".
import { isUuid, json, rpc, settings, stripe, verifyStripeSignature } from '../lib/server.mts'

type Outcome = { status: 'processed' | 'ignored'; paymentId?: string; note?: string }

async function findPayment(session: any): Promise<any | null> {
  const metaId = session?.metadata?.payment_id || session?.client_reference_id
  const found = await rpc('service_find_payment', {
    p_payment: isUuid(metaId) ? metaId : null,
    p_session: typeof session?.id === 'string' ? session.id : null,
    p_intent: null,
  })
  if (!found) return null
  // If the session is already attached to the payment row, it must match this event's session.
  if (found.stripe_checkout_session_id && found.stripe_checkout_session_id !== session.id) return null
  return found
}

async function paymentDetails(intentId: string | null): Promise<Record<string, unknown>> {
  if (!intentId) return {}
  try {
    const pi = await stripe('GET', `/payment_intents/${encodeURIComponent(intentId)}`, { expand: ['latest_charge'] })
    const charge = pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null
    return {
      payment_intent_id: pi.id,
      customer_id: typeof pi.customer === 'string' ? pi.customer : pi.customer?.id,
      payment_method_type: charge?.payment_method_details?.type || pi.payment_method_types?.[0],
      receipt_url: charge?.receipt_url,
      failure_message: pi.last_payment_error?.message,
    }
  } catch (e: any) {
    console.warn('Could not load payment intent details:', e?.message)
    return { payment_intent_id: intentId }
  }
}

async function handleSession(event: any): Promise<Outcome> {
  const session = event.data?.object
  if (!session || session.object !== 'checkout.session' || session.mode !== 'payment') {
    return { status: 'ignored', note: 'not a payment checkout session' }
  }
  const payment = await findPayment(session)
  if (!payment) return { status: 'ignored', note: 'no matching order payment' }

  const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null
  let target: string
  switch (event.type) {
    case 'checkout.session.completed':
      if (session.payment_status === 'paid') target = 'succeeded'
      else if (session.payment_status === 'unpaid') target = 'pending' // async methods (e.g. ACH) still processing
      else return { status: 'ignored', paymentId: payment.id, note: `payment_status ${session.payment_status}` }
      break
    case 'checkout.session.async_payment_succeeded':
      target = 'succeeded'
      break
    case 'checkout.session.async_payment_failed':
      target = 'failed'
      break
    case 'checkout.session.expired':
      target = 'expired'
      break
    default:
      return { status: 'ignored', paymentId: payment.id }
  }

  if (target === 'succeeded' && (session.currency !== 'usd' || session.payment_status !== 'paid')) {
    return { status: 'ignored', paymentId: payment.id, note: 'unexpected currency or unpaid session' }
  }

  const details: Record<string, unknown> = target === 'expired' ? {} : await paymentDetails(intentId)
  if (target === 'succeeded') details.amount_received_cents = session.amount_total
  const result = await rpc('service_apply_payment_status', {
    p_payment: payment.id,
    p_status: target,
    p_details: details,
  })

  // Only a signed, successful Stripe event may create a verified Stripe ledger row.
  // The RPC is service-role-only and idempotent by payment-intent reference.
  if (target === 'succeeded') {
    const amount = Number(session.amount_total)
    const occurredAt = Number(event.created)
    if (!payment.order_id || !Number.isSafeInteger(amount) || amount <= 0 ||
        !Number.isSafeInteger(occurredAt) || occurredAt <= 0) {
      throw new Error('Successful Stripe event is missing its order, amount, or event timestamp')
    }
    await rpc('service_record_stripe_payment_ledger', {
      p_order_id: payment.order_id,
      p_amount_cents: amount,
      p_currency: session.currency,
      p_occurred_at: new Date(occurredAt * 1000).toISOString(),
      p_source_reference: intentId ? `stripe-payment-intent:${intentId}` : `stripe-checkout-session:${session.id}`,
      p_event_id: event.id,
    })
  }

  return { status: 'processed', paymentId: payment.id, note: result?.applied ? undefined : `transition ${result?.from}->${result?.to} skipped` }
}

async function handleRefund(event: any): Promise<Outcome> {
  const charge = event.data?.object
  const intentId = typeof charge?.payment_intent === 'string' ? charge.payment_intent : null
  if (!intentId) return { status: 'ignored', note: 'no payment intent' }
  const payment = await rpc('service_find_payment', { p_payment: null, p_session: null, p_intent: intentId })
  if (!payment) return { status: 'ignored', note: 'no matching order payment' }
  if (!charge.refunded) return { status: 'ignored', paymentId: payment.id, note: 'partial refund — review in Stripe' }
  await rpc('service_apply_payment_status', { p_payment: payment.id, p_status: 'refunded', p_details: {} })
  return { status: 'processed', paymentId: payment.id }
}

export default async (req: Request) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' })
  const cfg = settings()
  if (!cfg.webhookSecret || !cfg.supabaseUrl || !cfg.serviceKey || !cfg.stripeKey) {
    console.error('stripe-webhook: missing configuration')
    return json(503, { error: 'Webhook not configured' }) // Stripe retries later
  }

  const payload = await req.text()
  if (!verifyStripeSignature(payload, req.headers.get('stripe-signature'), cfg.webhookSecret)) {
    return json(400, { error: 'Invalid signature' })
  }

  let event: any
  try {
    event = JSON.parse(payload)
  } catch {
    return json(400, { error: 'Invalid payload' })
  }
  if (typeof event?.id !== 'string' || typeof event?.type !== 'string') return json(400, { error: 'Invalid event' })

  const shouldProcess = await rpc<boolean>('service_claim_stripe_event', {
    p_event_id: event.id,
    p_type: event.type,
    p_livemode: !!event.livemode,
  })
  if (!shouldProcess) return json(200, { received: true, duplicate: true })

  try {
    let outcome: Outcome
    if (event.type.startsWith('checkout.session.')) outcome = await handleSession(event)
    else if (event.type === 'charge.refunded') outcome = await handleRefund(event)
    else outcome = { status: 'ignored' }

    await rpc('service_finish_stripe_event', {
      p_event_id: event.id,
      p_status: outcome.status,
      p_error: outcome.note ?? null,
      p_payment: outcome.paymentId ?? null,
    })
    return json(200, { received: true, status: outcome.status })
  } catch (e: any) {
    console.error('stripe-webhook processing error:', e?.message || e)
    await rpc('service_finish_stripe_event', {
      p_event_id: event.id,
      p_status: 'error',
      p_error: String(e?.message || e).slice(0, 500),
      p_payment: null,
    }).catch(() => {})
    return json(500, { error: 'Processing failed' }) // Stripe will retry
  }
}

export const config = { path: '/api/stripe-webhook', method: 'POST' }
