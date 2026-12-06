import { json, safeEqual, signAdminToken, verifyAdminToken } from './_utils.js';

export async function onRequestGet({ request, env }) {
  const configured = Boolean(env.ADMIN_PASSWORD);
  const authenticated = configured ? await verifyAdminToken(request, env) : false;
  return json({ ok: true, configured, authenticated });
}

export async function onRequestPost({ request, env }) {
  const expected = String(env.ADMIN_PASSWORD || '');
  if (!expected) {
    return json({ ok: false, error: 'ADMIN_PASSWORD is not configured in Cloudflare Environment Variables.' }, 500);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const password = String(body?.password || '');
  if (!safeEqual(password, expected)) {
    return json({ ok: false, error: 'รหัสผ่านไม่ถูกต้อง' }, 401);
  }
  const token = await signAdminToken(env);
  return json(
    { ok: true, token },
    200,
    {
      'Set-Cookie': `ys_admin_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${60 * 60 * 24 * 14}`
    }
  );
}

export async function onRequestDelete() {
  return json(
    { ok: true },
    200,
    {
      'Set-Cookie': 'ys_admin_token=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0'
    }
  );
}
