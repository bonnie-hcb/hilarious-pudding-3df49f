import { createServer } from 'node:http'
import createCheckout from './netlify/functions/create-checkout.mts'
import stripeWebhook from './netlify/functions/stripe-webhook.mts'

const allowedOrigins = new Set([
  'https://rentalcomplianceinc.com',
  'https://www.rentalcomplianceinc.com',
])

const server = createServer(async (incoming, outgoing) => {
  try {
    const origin = incoming.headers.origin || ''
    const isAllowedOrigin = allowedOrigins.has(origin)
    if (origin && isAllowedOrigin) {
      outgoing.setHeader('Access-Control-Allow-Origin', origin)
      outgoing.setHeader('Vary', 'Origin')
      outgoing.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      outgoing.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      outgoing.setHeader('Access-Control-Max-Age', '600')
    }

    if (incoming.method === 'GET' && incoming.url === '/healthz') {
      outgoing.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      outgoing.end(JSON.stringify({ ok: true }))
      return
    }

    if (incoming.method === 'OPTIONS') {
      outgoing.writeHead(origin && !isAllowedOrigin ? 403 : 204)
      outgoing.end()
      return
    }

    const url = new URL(incoming.url || '/', `http://${incoming.headers.host || 'localhost'}`)
    const handler =
      url.pathname === '/api/create-checkout' ? createCheckout :
      url.pathname === '/api/stripe-webhook' ? stripeWebhook :
      null

    if (!handler) {
      outgoing.writeHead(404, { 'content-type': 'application/json' })
      outgoing.end(JSON.stringify({ error: 'Not found' }))
      return
    }

    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks)
    const headers = new Headers()
    for (const [key, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) headers.set(key, value.join(', '))
      else if (value !== undefined) headers.set(key, value)
    }

    const request = new Request(`https://${incoming.headers.host || 'localhost'}${incoming.url || '/'}`, {
      method: incoming.method,
      headers,
      body: incoming.method === 'GET' || incoming.method === 'HEAD' ? undefined : rawBody,
    })
    const response = await handler(request)
    const responseHeaders = Object.fromEntries(response.headers.entries())
    outgoing.writeHead(response.status, responseHeaders)
    outgoing.end(Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    console.error('Request failed:', error)
    if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'application/json' })
    outgoing.end(JSON.stringify({ error: 'Internal server error' }))
  }
})

const port = Number(process.env.PORT || 10000)
server.listen(port, '0.0.0.0', () => console.log(`Rental Compliance payment API listening on ${port}`))
