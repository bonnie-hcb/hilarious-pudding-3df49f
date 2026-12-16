import { createHash, timingSafeEqual } from 'node:crypto'
import { gzipSync } from 'node:zlib'

type W9Row = {
  id: string
  inspector_id: string
  storage_path: string
  status: string
  submitted_at: string
  reviewed_at: string | null
  reviewed_by: string | null
  admin_note: string | null
}

const MAX_TOTAL_BYTES = 200 * 1024 * 1024
const PAGE_SIZE = 500

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function authorized(request: Request, expected: string) {
  const supplied = request.headers.get('authorization') || ''
  const prefix = 'Bearer '
  if (!supplied.startsWith(prefix)) return false
  const actual = Buffer.from(supplied.slice(prefix.length))
  const wanted = Buffer.from(expected)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

function octal(header: Buffer, offset: number, length: number, value: number) {
  const text = Math.max(0, value).toString(8).padStart(length - 1, '0').slice(-(length - 1))
  header.write(text + '\0', offset, length, 'ascii')
}

function tarEntry(name: string, data: Buffer) {
  if (Buffer.byteLength(name) > 100) throw new Error('Backup entry name is too long')
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  octal(header, 100, 8, 0o600)
  octal(header, 108, 8, 0)
  octal(header, 116, 8, 0)
  octal(header, 124, 12, data.length)
  octal(header, 136, 12, Math.floor(Date.now() / 1000))
  header.fill(0x20, 148, 156)
  header[156] = 0x30
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  octal(header, 148, 8, checksum)
  const padding = (512 - (data.length % 512)) % 512
  return padding ? Buffer.concat([header, data, Buffer.alloc(padding)]) : Buffer.concat([header, data])
}

function makeTarGz(entries: Array<{ name: string; data: Buffer }>) {
  const parts = entries.map((entry) => tarEntry(entry.name, entry.data))
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts), { level: 6 })
}

async function supabaseJson(url: string, key: string, path: string) {
  const response = await fetch(url + path, {
    headers: {
      apikey: key,
      authorization: 'Bearer ' + key,
      'accept-profile': 'public',
      'range-unit': 'items',
    },
    cache: 'no-store',
  })
  if (!response.ok) throw new Error('Supabase metadata request failed (' + response.status + ')')
  return response.json()
}

export default async function w9Backup(request: Request): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET', 'cache-control': 'no-store' } })
  }

  const token = process.env.W9_BACKUP_TOKEN || ''
  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/$/, '')
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!token || !supabaseUrl || !serviceKey) {
    return json(503, { error: 'W-9 backup endpoint is not configured' })
  }
  if (!authorized(request, token)) {
    return json(401, { error: 'Unauthorized' })
  }

  try {
    const rows: W9Row[] = []
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const query = new URLSearchParams({
        select: 'id,inspector_id,storage_path,status,submitted_at,reviewed_at,reviewed_by,admin_note',
        order: 'submitted_at.asc',
        limit: String(PAGE_SIZE),
        offset: String(offset),
      })
      const page = await supabaseJson(supabaseUrl, serviceKey, '/rest/v1/inspector_w9_submissions?' + query.toString())
      if (!Array.isArray(page)) throw new Error('Unexpected W-9 metadata response')
      rows.push(...page as W9Row[])
      if (page.length < PAGE_SIZE) break
      if (rows.length > 10000) throw new Error('W-9 backup exceeds the supported record count')
    }

    const entries: Array<{ name: string; data: Buffer }> = []
    const manifest = {
      format: 'rci-inspector-w9-backup-v1',
      created_at: new Date().toISOString(),
      document_count: rows.length,
      submissions: rows.map((row) => ({
        id: row.id,
        inspector_id: row.inspector_id,
        original_storage_path: row.storage_path,
        backup_file: 'documents/' + row.inspector_id + '/' + row.id + '.pdf',
        status: row.status,
        submitted_at: row.submitted_at,
        reviewed_at: row.reviewed_at,
        reviewed_by: row.reviewed_by,
        admin_note: row.admin_note,
      })),
    }
    entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })

    let totalBytes = entries[0].data.length
    for (const row of rows) {
      const encodedPath = row.storage_path.split('/').map(encodeURIComponent).join('/')
      const response = await fetch(supabaseUrl + '/storage/v1/object/inspector-w9/' + encodedPath, {
        headers: { apikey: serviceKey, authorization: 'Bearer ' + serviceKey },
        cache: 'no-store',
      })
      if (!response.ok) {
        throw new Error('A W-9 file could not be retrieved; backup aborted (' + response.status + ')')
      }
      const file = Buffer.from(await response.arrayBuffer())
      if (file.length > 10 * 1024 * 1024) throw new Error('A W-9 file exceeds the configured 10 MB limit')
      totalBytes += file.length
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('W-9 backup exceeds the 200 MB safety limit')
      entries.push({ name: 'documents/' + row.inspector_id + '/' + row.id + '.pdf', data: file })
    }

    const archive = makeTarGz(entries)
    const digest = createHash('sha256').update(archive).digest('hex')
    const date = new Date().toISOString().slice(0, 10)
    return new Response(archive, {
      status: 200,
      headers: {
        'content-type': 'application/gzip',
        'content-disposition': 'attachment; filename="rci-w9-backup-' + date + '.tar.gz"',
        'content-length': String(archive.length),
        'cache-control': 'no-store, private, max-age=0',
        pragma: 'no-cache',
        'x-rci-backup-sha256': digest,
        'x-rci-backup-count': String(rows.length),
      },
    })
  } catch (error) {
    // Do not log document contents, storage paths, or taxpayer information.
    console.error('W-9 backup failed:', error instanceof Error ? error.message : 'unknown error')
    return json(500, { error: 'W-9 backup failed; the previous USB backup must be kept' })
  }
}
