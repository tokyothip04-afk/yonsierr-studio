const VIDEO_MIME = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm'
};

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
  if (!mime || !env.ASSETS) {
    return next();
  }

  const assetRes = await env.ASSETS.fetch(new Request(url.toString(), { method: 'GET' }));
  if (!assetRes.ok || !assetRes.body) {
    return assetRes;
  }

  const total = Number(assetRes.headers.get('Content-Length') || 0);
  const etag = assetRes.headers.get('ETag');
  const baseHeaders = new Headers({
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*'
  });
  if (etag) baseHeaders.set('ETag', etag);

  const rangeHeader = request.headers.get('Range');
  if (request.method === 'HEAD') {
    try { await assetRes.body.cancel(); } catch {}
    if (total > 0 && rangeHeader) {
      const parsed = parseByteRange(rangeHeader, total);
      if (parsed && parsed.error === 416) {
        baseHeaders.set('Content-Range', `bytes */${total}`);
        return new Response(null, { status: 416, headers: baseHeaders });
      }
      if (parsed) {
        baseHeaders.set('Content-Range', `bytes ${parsed.start}-${parsed.end}/${total}`);
        baseHeaders.set('Content-Length', String(parsed.end - parsed.start + 1));
        return new Response(null, { status: 206, headers: baseHeaders });
      }
    }
    if (total > 0) baseHeaders.set('Content-Length', String(total));
    return new Response(null, { status: 200, headers: baseHeaders });
  }

  if (!rangeHeader || total <= 0) {
    if (total > 0) baseHeaders.set('Content-Length', String(total));
    return new Response(assetRes.body, { status: 200, headers: baseHeaders });
  }

  const parsed = parseByteRange(rangeHeader, total);
  if (!parsed) {
    baseHeaders.set('Content-Length', String(total));
    return new Response(assetRes.body, { status: 200, headers: baseHeaders });
  }
  if (parsed.error === 416) {
    try { await assetRes.body.cancel(); } catch {}
    baseHeaders.set('Content-Range', `bytes */${total}`);
    return new Response(null, { status: 416, headers: baseHeaders });
  }

  const { start, end } = parsed;
  const sliceLen = end - start + 1;
  baseHeaders.set('Content-Range', `bytes ${start}-${end}/${total}`);
  baseHeaders.set('Content-Length', String(sliceLen));

  const slicedStream = sliceByteStream(assetRes.body, start, end, waitUntil);
  return new Response(slicedStream, { status: 206, headers: baseHeaders });
}
