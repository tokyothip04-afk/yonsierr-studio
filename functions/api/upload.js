import { json, verifyAdminToken } from './_utils.js';

const ALLOWED_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm']);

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

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const rawName = String(body?.filename || 'upload.png');
  const ext = (rawName.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return json({ ok: false, error: 'รองรับเฉพาะไฟล์ .png .jpg .webp .gif .mp4 .webm ค่ะ' }, 400);
  }

  const base64 = String(body?.contentBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!base64 || base64.length > 28 * 1024 * 1024) {
    return json({ ok: false, error: 'ไฟล์มีขนาดใหญ่เกินไป (จำกัดไม่เกิน ~20 MB ต่อไฟล์บน Cloudflare Pages)' }, 400);
  }

  const safeStem = rawName
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'media';
  const fileName = `${Date.now()}-${safeStem}.${ext}`;
  const repoPath = `assets/${fileName}`;

  const apiRes = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${repoPath}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'yonsierr-studio-cms',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: `Upload media ${fileName}`,
      content: base64,
      branch: ghBranch
    })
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
