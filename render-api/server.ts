import { createServer } from 'node:http'
import createCheckout from './functions/create-checkout.mts'
import stripeWebhook from './functions/stripe-webhook.mts'
import w9Backup from './functions/w9-backup.mts'

const allowedOrigins = new Set([
  'https://rentalcomplianceinc.com',
  'https://www.rentalcomplianceinc.com',
])

const server = createServer(async (incoming, outgoing) => {
  const origin = incoming.headers.origin || ''
  const corsOrigin = allowedOrigins.has(origin) ? origin : ''

  if (corsOrigin) {
    outgoing.setHeader('Access-Control-Allow-Origin', corsOrigin)
    outgoing.setHeader('Vary', 'Origin')
    outgoing.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS, GET')
    outgoing.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Stripe-Signature')
    outgoing.setHeader('Access-Control-Max-Age', '86400')
  }

  if (incoming.method === 'OPTIONS') {
    outgoing.writeHead(corsOrigin ? 204 : 403)
    outgoing.end()
    return
  }

  const url = new URL(incoming.url || '/', `http://${incoming.headers.host || 'localhost'}`)
  if (incoming.method === 'GET' && url.pathname === '/healthz') {
    outgoing.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    outgoing.end(JSON.stringify({ ok: true, service: 'rental-compliance-payment-api' }))
    return
  }

  const handlers: Record<string, (req: Request) => Promise<Response>> = {
    '/api/create-checkout': createCheckout,
    '/api/stripe-webhook': stripeWebhook,
    '/api/admin/w9-backup': w9Backup,
  }
  const handler = handlers[url.pathname]
  if (!handler) {
    outgoing.writeHead(404, { 'content-type': 'application/json' })
    outgoing.end(JSON.stringify({ error: 'Not found' }))
    return
  }

  try {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks)
    const headers = new Headers()
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) value.forEach((v) => headers.append(key, v))
      else if (value !== undefined) headers.set(key, value)
    }

    const request = new Request(url, {
      method: incoming.method,
      headers,
      body: incoming.method === 'GET' || incoming.method === 'HEAD' ? undefined : rawBody,
    })
    const response = await handler(request)
    const responseHeaders = new Headers(response.headers)
    if (corsOrigin) responseHeaders.set('Access-Control-Allow-Origin', corsOrigin)
    responseHeaders.set('Vary', 'Origin')
    outgoing.writeHead(response.status, Object.fromEntries(responseHeaders.entries()))
    outgoing.end(Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    console.error('API request failed:', error)
    outgoing.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    outgoing.end(JSON.stringify({ error: 'Internal server error' }))
  }
})

const port = Number(process.env.PORT || 10000)
server.listen(port, '0.0.0.0', () => console.log(`Payment API listening on ${port}`))
