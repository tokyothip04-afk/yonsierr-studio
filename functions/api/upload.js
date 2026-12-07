import { json, verifyAdminToken } from './_utils.js';

const ALLOWED_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mov', 'm4v']);
const MAX_BINARY_BYTES = 20 * 1024 * 1024; // 20 MB ceiling

function uint8ToBase64Chunks(bytes) {
  const CHUNK = 30720; // multiple of 3 bytes so intermediate chunks have no '=' padding
  const subSize = 8192;
  const out = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    let bin = '';
    for (let j = 0; j < slice.length; j += subSize) {
      bin += String.fromCharCode.apply(null, slice.subarray(j, j + subSize));
    }
    out.push(btoa(bin));
  }
  return out;
}

function buildGitHubUploadBlob(bytes, fileName, branch) {
  const prefix = `{"message":${JSON.stringify(`Upload media ${fileName}`)},"branch":${JSON.stringify(branch)},"content":"`;
  const chunks = uint8ToBase64Chunks(bytes);
  return new Blob([prefix, ...chunks, '"}'], { type: 'application/json' });
}

export async function onRequestPost({ request, env }) {
  const isAdmin = await verifyAdminToken(request, env);
  if (!isAdmin) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const ghToken = String(env.GITHUB_TOKEN || '').trim();
  const ghRepo = String(env.GITHUB_REPO || '').trim(); // format: owner/repo
  const ghBranch = String(env.GITHUB_BRANCH || 'main').trim();
  if (!ghToken || !ghRepo) {
    return json({
      ok: false,
      code: 'GITHUB_NOT_CONFIGURED',
      error: 'ยังไม่ได้ตั้งค่า GITHUB_TOKEN / GITHUB_REPO ใน Cloudflare Environment Variables'
    }, 501);
  }

  const url = new URL(request.url);
  const isStreamBase64 = url.searchParams.get('encoding') === 'base64';
  const contentType = String(request.headers.get('Content-Type') || '').toLowerCase();
  const isJsonUpload = !isStreamBase64 && contentType.includes('application/json');

  let rawName = 'upload.png';
  let legacyBase64 = '';
  let binaryBytes = null;

  if (isJsonUpload) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: 'Invalid JSON body' }, 400);
    }
    rawName = String(body?.filename || 'upload.png');
    legacyBase64 = String(body?.contentBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  } else {
    const hdrName = request.headers.get('X-Filename') || '';
    let decodedHdr = hdrName;
    try { if (hdrName) decodedHdr = decodeURIComponent(hdrName); } catch {}
    rawName = String(url.searchParams.get('filename') || decodedHdr || 'upload.mp4');
  }

  const ext = (rawName.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return json({ ok: false, error: 'รองรับเฉพาะไฟล์ .png .jpg .webp .gif .mp4 .webm .mov .m4v ค่ะ' }, 400);
  }

  const safeStem = rawName
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'media';
  const fileName = `${Date.now()}-${safeStem}.${ext}`;
  const repoPath = `assets/${fileName}`;

  if (isStreamBase64) {
    if (!request.body) {
      return json({ ok: false, error: 'Missing request body' }, 400);
    }
    const contentLen = Number(request.headers.get('Content-Length') || 0);
    if (contentLen > 28 * 1024 * 1024) {
      return json({ ok: false, error: 'ไฟล์มีขนาดใหญ่เกินไป (จำกัดไม่เกิน ~20 MB ต่อไฟล์บน Cloudflare Pages)' }, 400);
    }
    const te = new TextEncoder();
    const prefixBytes = te.encode(`{"message":${JSON.stringify(`Upload media ${fileName}`)},"branch":${JSON.stringify(ghBranch)},"content":"`);
    const suffixBytes = te.encode('"}');
    const totalLen = prefixBytes.byteLength + contentLen + suffixBytes.byteLength;
    const { readable, writable } = (Number.isFinite(contentLen) && contentLen > 0 && typeof FixedLengthStream === 'function')
      ? new FixedLengthStream(totalLen)
      : new TransformStream();

    const writer = writable.getWriter();
    let streamErr = null;
    const pipePromise = (async () => {
      try {
        await writer.write(prefixBytes);
        const reader = request.body.getReader();
        let streamed = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) {
            streamed += value.byteLength;
            if (streamed > 28 * 1024 * 1024) {
              throw new Error('PAYLOAD_TOO_LARGE');
            }
            await writer.write(value);
          }
        }
        await writer.write(suffixBytes);
        await writer.close();
      } catch (err) {
        streamErr = err;
        try { await writer.abort(err); } catch {}
      }
    })();

    const [apiRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${ghRepo}/contents/${repoPath}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'yonsierr-studio-cms',
          'Content-Type': 'application/json'
        },
        body: readable
      }),
      pipePromise
    ]);

    if (streamErr && streamErr.message === 'PAYLOAD_TOO_LARGE') {
      return json({ ok: false, error: 'ไฟล์มีขนาดใหญ่เกินไป (จำกัดไม่เกิน ~20 MB ต่อไฟล์บน Cloudflare Pages)' }, 400);
    }
    if (!apiRes.ok) {
      const errText = await apiRes.text().catch(() => '');
      return json({ ok: false, error: `GitHub API error (${apiRes.status}): ${errText.slice(0, 180)}` }, 502);
    }
    return json({
      ok: true,
      url: `./assets/${fileName}`,
      filename: fileName
    });
  }

  if (isJsonUpload) {
    if (!legacyBase64 || legacyBase64.length > 28 * 1024 * 1024) {
      return json({ ok: false, error: 'ไฟล์มีขนาดใหญ่เกินไป (จำกัดไม่เกิน ~20 MB ต่อไฟล์บน Cloudflare Pages)' }, 400);
    }
  } else {
    binaryBytes = new Uint8Array(await request.arrayBuffer());
    if (!binaryBytes.byteLength || binaryBytes.byteLength > MAX_BINARY_BYTES) {
      return json({ ok: false, error: 'ไฟล์มีขนาดใหญ่เกินไป (จำกัดไม่เกิน 20 MB ต่อไฟล์บน Cloudflare Pages)' }, 400);
    }
  }

  const ghBody = isJsonUpload
    ? JSON.stringify({
        message: `Upload media ${fileName}`,
        content: legacyBase64,
        branch: ghBranch
      })
    : buildGitHubUploadBlob(binaryBytes, fileName, ghBranch);
  binaryBytes = null;

  const apiRes = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${repoPath}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'yonsierr-studio-cms',
      'Content-Type': 'application/json'
    },
    body: ghBody
  });

  if (!apiRes.ok) {
    const errText = await apiRes.text().catch(() => '');
    return json({ ok: false, error: `GitHub API error (${apiRes.status}): ${errText.slice(0, 180)}` }, 502);
  }

  return json({
    ok: true,
    url: `./assets/${fileName}`,
    filename: fileName
  });
}
