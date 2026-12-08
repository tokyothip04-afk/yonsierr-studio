const VIDEO_MIME = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm'
};

const SIZE_CACHE = new Map();

function parseByteRange(rangeHeader, total) {
  if (!rangeHeader || !/^bytes=/i.test(rangeHeader)) return null;
  const spec = rangeHeader.replace(/^bytes=/i, '').trim();
  if (!spec || spec.includes(',')) return null;
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m) return { error: 416 };
  const [, startStr, endStr] = m;
  if (startStr === '' && endStr === '') return { error: 416 };

  let start;
  let end;
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return { error: 416 };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? total - 1 : Math.min(total - 1, Number(endStr));
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return { error: 416 };
  }
  return { start, end };
}

function sliceByteStream(body, start, end, waitUntil) {
  const sliceLen = end - start + 1;
  const { readable, writable } = typeof FixedLengthStream === 'function'
    ? new FixedLengthStream(sliceLen)
    : new TransformStream();

  const writer = writable.getWriter();
  const pipePromise = (async () => {
    const reader = body.getReader();
    let pos = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        const chunkStart = pos;
        const chunkEnd = pos + value.byteLength - 1;
        pos += value.byteLength;
        if (chunkEnd < start) continue;
        if (chunkStart > end) {
          try { await reader.cancel(); } catch {}
          break;
        }
        const s = Math.max(0, start - chunkStart);
        const e = Math.min(value.byteLength, end - chunkStart + 1);
        const out = (s === 0 && e === value.byteLength) ? value : value.subarray(s, e);
        if (out.byteLength) await writer.write(out);
        if (pos > end) {
          try { await reader.cancel(); } catch {}
          break;
        }
      }
      await writer.close();
    } catch (err) {
      try { await reader.cancel(); } catch {}
      try { await writer.abort(err); } catch {}
    }
  })();

  if (typeof waitUntil === 'function') {
    waitUntil(pipePromise);
  }
  return readable;
}

export async function onRequest({ request, env, next, waitUntil }) {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return next();
  }
  const extMatch = /\.([a-z0-9]+)$/i.exec(url.pathname);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  const mime = VIDEO_MIME[ext];
  if (!env.ASSETS) {
    return next();
  }
  if (!mime) {
    const assetRes = await env.ASSETS.fetch(request);
    const ct = String(assetRes.headers.get('Content-Type') || '').toLowerCase();
    if (!assetRes.ok || ct.includes('text/html')) {
      return new Response('Asset not found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }
    const headers = new Headers(assetRes.headers);
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(assetRes.body, { status: assetRes.status, headers });
  }

  const assetRes = await env.ASSETS.fetch(new Request(url.toString(), { method: 'GET' }));
  const vidCt = String(assetRes.headers.get('Content-Type') || '').toLowerCase();
  if (!assetRes.ok || !assetRes.body || vidCt.includes('text/html')) {
    return new Response('Asset not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }

  let total = Number(assetRes.headers.get('Content-Length') || 0) || SIZE_CACHE.get(url.pathname) || 0;
  let buf = null;
  if (!(total > 0)) {
    buf = await assetRes.arrayBuffer();
    total = buf.byteLength;
    if (total > 0) {
      if (SIZE_CACHE.size >= 256) SIZE_CACHE.delete(SIZE_CACHE.keys().next().value);
      SIZE_CACHE.set(url.pathname, total);
    }
  }

  const etag = assetRes.headers.get('ETag');
  const baseHeaders = new Headers({
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*'
  });
  if (etag) baseHeaders.set('ETag', etag);

  const rangeHeader = request.headers.get('Range');
  const parsed = rangeHeader ? parseByteRange(rangeHeader, total) : null;

  if (parsed && parsed.error === 416) {
    if (!buf) { try { await assetRes.body.cancel(); } catch {} }
    baseHeaders.set('Content-Range', `bytes */${total}`);
    return new Response(null, { status: 416, headers: baseHeaders });
  }

  if (parsed) {
    const { start, end } = parsed;
    const sliceLen = end - start + 1;
    baseHeaders.set('Content-Range', `bytes ${start}-${end}/${total}`);
    baseHeaders.set('Content-Length', String(sliceLen));
    if (request.method === 'HEAD') {
      if (!buf) { try { await assetRes.body.cancel(); } catch {} }
      return new Response(null, { status: 206, headers: baseHeaders });
    }
    const body = buf ? buf.slice(start, end + 1) : sliceByteStream(assetRes.body, start, end, waitUntil);
    buf = null;
    return new Response(body, { status: 206, headers: baseHeaders });
  }

  baseHeaders.set('Content-Length', String(total));
  if (request.method === 'HEAD') {
    if (!buf) { try { await assetRes.body.cancel(); } catch {} }
    return new Response(null, { status: 200, headers: baseHeaders });
  }
  return new Response(buf || assetRes.body, { status: 200, headers: baseHeaders });
}
