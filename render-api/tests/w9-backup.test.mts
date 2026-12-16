import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import w9Backup from '../functions/w9-backup.mts'

test('W-9 backup rejects requests without the dedicated token', async () => {
  process.env.W9_BACKUP_TOKEN = 'test-backup-token'
  process.env.SUPABASE_URL = 'https://supabase.example'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
  const response = await w9Backup(new Request('https://api.example/api/admin/w9-backup'))
  assert.equal(response.status, 401)
})

test('W-9 backup returns a complete archive and a matching SHA-256 header', async () => {
  process.env.W9_BACKUP_TOKEN = 'test-backup-token'
  process.env.SUPABASE_URL = 'https://supabase.example'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.includes('/rest/v1/inspector_w9_submissions')) {
      return new Response(JSON.stringify([{
        id: '11111111-1111-4111-8111-111111111111',
        inspector_id: '22222222-2222-4222-8222-222222222222',
        storage_path: '22222222-2222-4222-8222-222222222222/w9.pdf',
        status: 'approved',
        submitted_at: '2026-12-16T20:00:00.000Z',
        reviewed_at: '2026-12-16T21:00:00.000Z',
        reviewed_by: '33333333-3333-4333-8333-333333333333',
        admin_note: null,
      }]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/storage/v1/object/inspector-w9/')) {
      return new Response(Buffer.from('%PDF-1.7 TEST-W9-DOCUMENT'), { status: 200 })
    }
    throw new Error('Unexpected mocked fetch URL: ' + url)
  }

  try {
    const response = await w9Backup(new Request('https://api.example/api/admin/w9-backup', {
      headers: { authorization: 'Bearer test-backup-token' },
    }))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-rci-backup-count'), '1')
    const archive = Buffer.from(await response.arrayBuffer())
    const digest = createHash('sha256').update(archive).digest('hex')
    assert.equal(response.headers.get('x-rci-backup-sha256'), digest)
    const tar = gunzipSync(archive)
    const tarText = tar.toString('utf8')
    assert.match(tarText, /rci-inspector-w9-backup-v1/)
    assert.match(tarText, /TEST-W9-DOCUMENT/)
    assert.match(tarText, /documents\/22222222-2222-4222-8222-222222222222\/11111111-1111-4111-8111-111111111111\.pdf/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
