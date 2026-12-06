export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders
    }
  });
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hmacSha256(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(sig);
}

export function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

export async function signAdminToken(env, ttlSeconds = 60 * 60 * 24 * 14) {
  const secret = String(env.ADMIN_SECRET || env.ADMIN_PASSWORD || '');
  if (!secret) return '';
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `admin.${exp}`;
  const sig = await hmacSha256(secret, payload);
  return `${payload}.${sig}`;
}

export function extractToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)ys_admin_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

export async function verifyAdminToken(request, env) {
  const secret = String(env.ADMIN_SECRET || env.ADMIN_PASSWORD || '');
  if (!secret) return false;
  const token = extractToken(request);
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'admin') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacSha256(secret, `${parts[0]}.${parts[1]}`);
  return safeEqual(parts[2], expected);
}

export async function ensureStateTable(db) {
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS site_data (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL)'
    )
    .run();
}

export async function readSiteUpdatedAt(db) {
  await ensureStateTable(db);
  const row = await db
    .prepare('SELECT updated_at FROM site_data WHERE id = ?')
    .bind('main')
    .first();
  return {
    hasData: Boolean(row),
    updatedAt: row && row.updated_at ? String(row.updated_at) : ''
  };
}

export async function readSiteStateRecord(db) {
  await ensureStateTable(db);
  const row = await db
    .prepare('SELECT payload, updated_at FROM site_data WHERE id = ?')
    .bind('main')
    .first();
  if (!row || !row.payload) {
    return { state: null, updatedAt: row && row.updated_at ? String(row.updated_at) : '' };
  }
  try {
    return {
      state: JSON.parse(row.payload),
      updatedAt: row.updated_at ? String(row.updated_at) : ''
    };
  } catch {
    return { state: null, updatedAt: row.updated_at ? String(row.updated_at) : '' };
  }
}

export async function readSiteState(db) {
  const rec = await readSiteStateRecord(db);
  return rec.state;
}

export async function writeSiteState(db, stateObj) {
  await ensureStateTable(db);
  const now = new Date().toISOString();
  const payload = JSON.stringify(stateObj);
  await db
    .prepare(
      'INSERT INTO site_data (id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at'
    )
    .bind('main', payload, now)
    .run();
  return now;
}
