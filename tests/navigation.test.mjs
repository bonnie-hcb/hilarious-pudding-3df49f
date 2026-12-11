// Navigation tests for the public site: customer order CTAs must reach the
// implemented order flow (the #order form on the home page), and no internal
// link may point at a page that does not exist.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (f) => readFileSync(join(root, f), 'utf8')
const pages = readdirSync(root).filter((f) => f.endsWith('.html'))
const index = read('index.html')
const toml = read('netlify.toml')
const PORTAL = 'https://app.rentalcomplianceinc.com'

function hrefs(html) {
  return [...html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ href: m[1], text: m[2].replace(/<[^>]+>/g, '').trim() }))
}
const ids = (html) => new Set([...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]))

// Resolve an internal href the way Netlify serves this site (pretty URLs on).
function resolve(from, href) {
  const [pathPart, hash = ''] = href.split('#')
  let file
  if (pathPart === '') file = from
  else {
    let p = pathPart.split('?')[0].replace(/^\//, '')
    if (p === '' || p.endsWith('/')) p += 'index.html'
    if (!p.endsWith('.html') && !existsSync(join(root, p))) p += '.html'
    file = p
  }
  return { file, hash }
}

test('the public order form exists on the home page and uses the existing order flow', () => {
  assert.ok(ids(index).has('order'), 'index.html has #order')
  assert.match(index, /<form id="orderForm"/)
  assert.match(index, /<script src="\/assets\/order-form\.js"><\/script>/)
  const js = read('assets/order-form.js')
  assert.match(js, /sb\.rpc\("customer_create_order"/, 'orders are created via customer_create_order')
  assert.match(js, /startCheckout\(/, 'orders continue to Stripe checkout')
})

test('"1. Submit Order Online" is a plain, non-clickable step heading like steps 2 and 3', () => {
  const section = index.match(/<div id="how-it-works"[\s\S]*?<div id="order"/)
  assert.ok(section, 'How It Works section exists')
  const headings = [...section[0].matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((m) => m[1])
  assert.deepEqual(headings, [
    '1. Submit Order Online',
    '2. Tenant Scheduling &amp; Walk-Through',
    '3. QA Approval &amp; PDF Delivery',
  ])
  assert.ok(!/<a\b/i.test(section[0]), 'no links inside the How It Works steps')
  assert.ok(!hrefs(index).some((a) => /Submit Order Online/.test(a.text)), '"Submit Order Online" is not a link')
})

test('the "Order Inspection" CTAs exist and point at the home page order form', () => {
  const ctas = pages.flatMap((p) => hrefs(read(p)).filter((a) => /order inspection/i.test(a.text)))
  assert.ok(ctas.length > 0, 'at least one "Order Inspection" CTA exists')
})

test('every customer order CTA points at the order form', () => {
  for (const page of pages) {
    for (const a of hrefs(read(page))) {
      if (!/\b(order inspection|order an inspection|submit order)/i.test(a.text)) continue
      const { file, hash } = resolve(page, a.href)
      assert.equal(file, 'index.html', `${page}: "${a.text}" -> ${a.href}`)
      assert.equal(hash, 'order', `${page}: "${a.text}" -> ${a.href}`)
    }
  }
})

test('no internal link points at a missing page or anchor', () => {
  for (const page of pages) {
    for (const { href } of hrefs(read(page))) {
      if (/^(https?:|mailto:|tel:|javascript:)/.test(href) || href === '#' || href.includes("'")) continue
      const { file, hash } = resolve(page, href)
      assert.ok(existsSync(join(root, file)), `${page}: ${href} -> missing ${file}`)
      if (hash) assert.ok(ids(read(file)).has(hash), `${page}: ${href} -> missing #${hash} in ${file}`)
    }
  }
})

test('common order URLs redirect to the order form instead of 404', () => {
  for (const from of ['/order', '/order.html', '/order-inspection', '/submit-order']) {
    const re = new RegExp(`\\[\\[redirects\\]\\]\\s*from = "${from.replace('.', '\\.')}"\\s*to = "/#order"\\s*status = 301`)
    assert.match(toml, re, `${from} redirects to /#order`)
  }
})

test('the inspector/admin portal links are unchanged', () => {
  const portalLinks = hrefs(index).filter((a) => a.href.startsWith(PORTAL))
  assert.equal(portalLinks.length, 2)
  assert.ok(portalLinks.every((a) => a.href === PORTAL))
})
