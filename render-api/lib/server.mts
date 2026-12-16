// Shared server-side helpers for the payment functions.
// Secrets are read from Netlify environment variables only and never sent to the browser.
import { createHmac, timingSafeEqual } from 'node:crypto'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

export function env(name: string): string {
  const fromNetlify = (globalThis as any).Netlify?.env?.get?.(name)
  return (fromNetlify ?? process.env[name] ?? '').trim()
}

/**
 * Reduces a configured Supabase URL to its project origin (https://<ref>.supabase.co).
 * The env var is sometimes pasted as the REST endpoint (".../rest/v1/"), which would
 * otherwise make every call hit ".../rest/v1/rest/v1/..." or ".../rest/v1/auth/v1/...".
 */
export function supabaseOrigin(raw: string): string {
  if (!raw) return ''
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.origin : ''
  } catch {
    return ''
  }
}

export function settings() {
  return {
    supabaseUrl: supabaseOrigin(env('SUPABASE_URL') || env('VITE_SUPABASE_URL')),
    serviceKey: env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SECRET_KEY'),
    stripeKey: env('STRIPE_SECRET_KEY'),
    webhookSecret: env('STRIPE_WEBHOOK_SECRET'),
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

export class HttpError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

// ---------- Supabase (service role, server only) ----------

export async function rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { supabaseUrl, serviceKey } = settings()
  const res = await fetch(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(args),
  })
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `Supabase RPC ${fn} failed (${res.status})`
    throw new Error(String(msg))
  }
  return data as T
}

/** Verifies a Supabase access token with Supabase Auth and returns the user id. */
export async function verifyUser(req: Request): Promise<{ id: string; email?: string }> {
  const auth = req.headers.get('authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token || token.length > 4096) throw new HttpError(401, 'UNAUTHENTICATED', 'Please sign in again.')
  const { supabaseUrl, serviceKey } = settings()
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: serviceKey, authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new HttpError(401, 'UNAUTHENTICATED', 'Your session has expired. Please sign in again.')
  const user = await res.json()
  if (!isUuid(user?.id)) throw new HttpError(401, 'UNAUTHENTICATED', 'Please sign in again.')
  return { id: user.id, email: user.email }
}

// ---------- Stripe (REST API, no SDK) ----------

function formEncode(obj: Record<string, unknown>, prefix = '', out: string[] = []): string[] {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue
    const key = prefix ? `${prefix}[${k}]` : k
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === 'object') formEncode(item as any, `${key}[${i}]`, out)
        else out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`)
      })
    } else if (typeof v === 'object') {
      formEncode(v as any, key, out)
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`)
    }
  }
  return out
}

export async function stripe<T = any>(
  method: 'GET' | 'POST',
  path: string,
  params?: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<T> {
  const { stripeKey } = settings()
  const headers: Record<string, string> = {
    authorization: `Bearer ${stripeKey}`,
    'stripe-version': '2024-06-20',
  }
  let url = `https://api.stripe.com/v1${path}`
  let body: string | undefined
  const encoded = params ? formEncode(params).join('&') : ''
  if (method === 'GET') {
    if (encoded) url += `?${encoded}`
  } else {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    body = encoded
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey
  }
  const res = await fetch(url, { method, headers, body })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Stripe request failed (${res.status})`)
    ;(err as any).stripeCode = data?.error?.code
    throw err
  }
  return data as T
}

/**
 * Verifies a Stripe-Signature header (HMAC-SHA256 over "timestamp.payload")
 * as described in https://docs.stripe.com/webhooks#verify-manually
 */
export function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!header || !secret) return false
  let timestamp = ''
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k === 't') timestamp = v
    else if (k === 'v1') signatures.push(v)
  }
  const ts = Number(timestamp)
  if (!timestamp || !Number.isFinite(ts) || signatures.length === 0) return false
  if (Math.abs(nowSec - ts) > toleranceSec) return false
  const expected = Buffer.from(createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex'))
  return signatures.some((sig) => {
    const given = Buffer.from(sig)
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}

// ---------- Redirect origin allow-list ----------

const PROD_ORIGIN = 'https://rentalcomplianceinc.com'

export function safeOrigin(req: Request): string {
  try {
    const origin = new URL(req.url).origin
    const host = new URL(origin).hostname
    const allowed =
      host === 'rentalcomplianceinc.com' ||
      host === 'www.rentalcomplianceinc.com' ||
      host === 'hilarious-pudding-3df49f.netlify.app' ||
      host.endsWith('--hilarious-pudding-3df49f.netlify.app') ||
      host === 'localhost' ||
      host === '127.0.0.1'
    return allowed ? origin : PROD_ORIGIN
  } catch {
    return PROD_ORIGIN
  }
}
