import { json, readSiteStateRecord, readSiteUpdatedAt, verifyAdminToken, writeSiteState } from './_utils.js';

function sanitizePublicState(state) {
  if (!state || typeof state !== 'object') return null;
  const copy = { ...state };
  // Never expose private client order history or payment account/QR details to public storefront
  delete copy.orders;
  delete copy.payment;
  return copy;
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) {
    return json({ ok: false, error: 'D1 binding "DB" is not configured.' }, 501);
  }
  const url = new URL(request.url);
  if (url.searchParams.get('meta') === '1') {
    const meta = await readSiteUpdatedAt(env.DB);
    return json({
      ok: true,
      hasData: meta.hasData,
      updatedAt: meta.updatedAt
    });
  }
  const isAdmin = await verifyAdminToken(request, env);
  const { state, updatedAt } = await readSiteStateRecord(env.DB);
  return json({
    ok: true,
    hasData: Boolean(state),
    updatedAt,
    isAdmin,
    state: isAdmin ? state : sanitizePublicState(state)
  });
}

export async function onRequestPut({ request, env }) {
  if (!env.DB) {
    return json({ ok: false, error: 'D1 binding "DB" is not configured.' }, 501);
  }
  const isAdmin = await verifyAdminToken(request, env);
  if (!isAdmin) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  const nextState = body && body.state && typeof body.state === 'object' ? body.state : body;
  if (!nextState || typeof nextState !== 'object' || (!nextState.home && !nextState.rates && !nextState.gallery)) {
    return json({ ok: false, error: 'Invalid state payload' }, 400);
  }
  const updatedAt = await writeSiteState(env.DB, nextState);
  return json({ ok: true, updatedAt });
}
