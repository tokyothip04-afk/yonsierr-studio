import { json, readSiteState, writeSiteState } from './_utils.js';

const ALLOWED_AVAS = ['🐣', '🍋', '🍀', '🌼', '🫧', '🧁'];

export async function onRequestPost({ request, env }) {
  if (!env.DB) {
    return json({ ok: false, error: 'D1 binding "DB" is not configured.' }, 501);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const rawName = String(body?.name || '').trim().replace(/^@+/, '').slice(0, 40) || 'guest';
  const rawText = String(body?.text || '').trim().slice(0, 300);
  if (!rawText) {
    return json({ ok: false, error: 'กรุณาพิมพ์ข้อความก่อนส่งค่ะ' }, 400);
  }
  const ava = ALLOWED_AVAS.includes(body?.ava) ? body.ava : ALLOWED_AVAS[Math.floor(Math.random() * ALLOWED_AVAS.length)];
  const entry = {
    id: Date.now(),
    name: rawName,
    ava,
    text: rawText,
    date: new Date().toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }),
    pinned: false
  };

  const state = await readSiteState(env.DB);
  if (!state) {
    return json({ ok: false, error: 'Site state has not been initialized by admin yet.' }, 409);
  }
  if (!Array.isArray(state.guestbook)) state.guestbook = [];
  state.guestbook.unshift(entry);
  if (state.guestbook.length > 200) state.guestbook = state.guestbook.slice(0, 200);
  await writeSiteState(env.DB, state);

  return json({ ok: true, entry });
}
