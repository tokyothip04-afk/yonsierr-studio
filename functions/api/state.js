import { json, readSiteStateRecord, readSiteUpdatedAt, verifyAdminToken, writeSiteState } from './_utils.js';

function sanitizePublicState(state) {
  if (!state || typeof state !== 'object') return null;
  const copy = { ...state };
  // Never expose private client order history or payment account/QR details to public storefront
  delete copy.orders;
  delete copy.payment;
  return copy;
}

function buildLitePublicState(state) {
  const copy = sanitizePublicState(state);
  if (!copy) return null;
  if (Array.isArray(copy.gallery) && copy.gallery.length > 6) {
    const customIds = new Set();
    if (Array.isArray(copy.homeBlocks)) {
      for (const b of copy.homeBlocks) {
        if (b && b.type === 'artstrip' && b.source === 'custom' && Array.isArray(b.artIds)) {
          for (const id of b.artIds) customIds.add(String(id));
        }
      }
    }
    const activeGalIds = new Set(
      Array.isArray(copy.services)
        ? copy.services.filter(s => s && s.showInGallery !== false && s.id).map(s => s.id)
        : []
    );
    const allEntries = copy.gallery.map((g, realIdx) => ({ g, realIdx }));
    const stripPool = allEntries.filter(({ g }) => g && (!activeGalIds.size || activeGalIds.has(g.mode)));
    const ordered = [...(stripPool.length ? stripPool : allEntries)];
    if ((copy.gallerySortMode || 'rating') === 'rating') {
      ordered.sort((a, b) => (Number(b.g?.rating) || 0) - (Number(a.g?.rating) || 0) || (a.realIdx - b.realIdx));
    }
    const pickedIdx = new Set();
    const liteGallery = [];
    for (const item of ordered) {
      if (liteGallery.length >= 6) break;
      if (!pickedIdx.has(item.realIdx)) {
        pickedIdx.add(item.realIdx);
        liteGallery.push(item.g);
      }
    }
    if (customIds.size) {
      for (const item of allEntries) {
        if (item.g && customIds.has(String(item.g.id)) && !pickedIdx.has(item.realIdx)) {
          pickedIdx.add(item.realIdx);
          liteGallery.push(item.g);
        }
      }
    }
    copy.gallery = liteGallery;
  }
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
  const isLite = url.searchParams.get('lite') === '1';
  const [isAdmin, record] = await Promise.all([
    isLite ? Promise.resolve(false) : verifyAdminToken(request, env),
    readSiteStateRecord(env.DB)
  ]);
  const { state, updatedAt } = record;
  if (isLite) {
    const pub = sanitizePublicState(state);
    const pubLen = pub ? JSON.stringify(pub).length : 0;
    if (pubLen <= 150_000) {
      return json({
        ok: true,
        hasData: Boolean(state),
        updatedAt,
        isAdmin: false,
        isLite: false,
        galleryTotal: Array.isArray(state?.gallery) ? state.gallery.length : 0,
        state: pub
      });
    }
    return json({
      ok: true,
      hasData: Boolean(state),
      updatedAt,
      isAdmin: false,
      isLite: true,
      galleryTotal: Array.isArray(state?.gallery) ? state.gallery.length : 0,
      state: buildLitePublicState(state)
    });
  }
  return json({
    ok: true,
    hasData: Boolean(state),
    updatedAt,
    isAdmin,
    isLite: false,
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
