import { json, readSiteStateRecord, verifyAdminToken } from './_utils.js';

function normalizeAssetPath(raw) {
  let s = String(raw || '').trim();
  if (!s || s.startsWith('data:') || s.startsWith('blob:')) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).pathname;
    } catch {
      return '';
    }
  }
  s = s.split('#')[0].split('?')[0].replace(/^\.\//, '').replace(/^\/+/, '');
  try {
    s = decodeURIComponent(s);
  } catch {}
  if (!s.startsWith('assets/') || s === 'assets/.gitkeep' || s.includes('..')) return '';
  return s;
}

function collectUsedAssetPaths(val, out = new Set()) {
  if (!val) return out;
  if (typeof val === 'string') {
    const direct = normalizeAssetPath(val);
    if (direct) out.add(direct);
    if (val.includes('assets/')) {
      const matches = val.match(/(?:\.\/|\/)?assets\/[a-zA-Z0-9._~/%-]+/g);
      if (matches) {
        for (const m of matches) {
          const p = normalizeAssetPath(m);
          if (p) out.add(p);
        }
      }
    }
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectUsedAssetPaths(item, out);
    return out;
  }
  if (typeof val === 'object') {
    for (const k of Object.keys(val)) collectUsedAssetPaths(val[k], out);
  }
  return out;
}

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'yonsierr-studio-cms',
    'Content-Type': 'application/json'
  };
}

function getGitHubConfig(env) {
  const ghToken = String(env.GITHUB_TOKEN || '').trim();
  const ghRepo = String(env.GITHUB_REPO || '').trim();
  const ghBranch = String(env.GITHUB_BRANCH || 'main').trim();
  if (!ghToken || !ghRepo) return null;
  return { ghToken, ghRepo, ghBranch };
}

async function listRepoAssets(cfg) {
  const headers = ghHeaders(cfg.ghToken);
  const refRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/refs/heads/${encodeURIComponent(cfg.ghBranch)}`,
    { headers }
  );
  if (!refRes.ok) {
    const txt = await refRes.text().catch(() => '');
    throw new Error(`GitHub ref error (${refRes.status}): ${txt.slice(0, 140)}`);
  }
  const refData = await refRes.json();
  const headSha = refData?.object?.sha;
  if (!headSha) throw new Error('Missing branch head SHA');

  const treeRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/trees/${headSha}?recursive=1`,
    { headers }
  );
  if (!treeRes.ok) {
    const txt = await treeRes.text().catch(() => '');
    throw new Error(`GitHub tree error (${treeRes.status}): ${txt.slice(0, 140)}`);
  }
  const treeData = await treeRes.json();
  const files = (treeData?.tree || [])
    .filter(item => item && item.type === 'blob' && typeof item.path === 'string')
    .filter(item => item.path.startsWith('assets/') && item.path !== 'assets/.gitkeep')
    .map(item => ({
      path: item.path,
      name: item.path.slice('assets/'.length),
      size: Number(item.size || 0),
      sha: item.sha
    }));
  return { headSha, files };
}

async function deleteRepoPathsBatch(cfg, pathsToDelete, commitMessage) {
  const headers = ghHeaders(cfg.ghToken);
  const refRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/refs/heads/${encodeURIComponent(cfg.ghBranch)}`,
    { headers }
  );
  if (!refRes.ok) {
    const txt = await refRes.text().catch(() => '');
    throw new Error(`GitHub ref error (${refRes.status}): ${txt.slice(0, 140)}`);
  }
  const refData = await refRes.json();
  const baseCommitSha = refData?.object?.sha;
  if (!baseCommitSha) throw new Error('Missing branch head SHA');

  const commitRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/commits/${baseCommitSha}`,
    { headers }
  );
  if (!commitRes.ok) {
    const txt = await commitRes.text().catch(() => '');
    throw new Error(`GitHub commit fetch error (${commitRes.status}): ${txt.slice(0, 140)}`);
  }
  const commitData = await commitRes.json();
  const baseTreeSha = commitData?.tree?.sha;
  if (!baseTreeSha) throw new Error('Missing base tree SHA');

  const newTreeRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/trees`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: pathsToDelete.map(p => ({
          path: p,
          mode: '100644',
          type: 'blob',
          sha: null
        }))
      })
    }
  );
  if (!newTreeRes.ok) {
    const txt = await newTreeRes.text().catch(() => '');
    throw new Error(`GitHub tree update error (${newTreeRes.status}): ${txt.slice(0, 140)}`);
  }
  const newTreeData = await newTreeRes.json();

  const newCommitRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/commits`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: commitMessage,
        tree: newTreeData.sha,
        parents: [baseCommitSha]
      })
    }
  );
  if (!newCommitRes.ok) {
    const txt = await newCommitRes.text().catch(() => '');
    throw new Error(`GitHub commit create error (${newCommitRes.status}): ${txt.slice(0, 140)}`);
  }
  const newCommitData = await newCommitRes.json();

  const patchRes = await fetch(
    `https://api.github.com/repos/${cfg.ghRepo}/git/refs/heads/${encodeURIComponent(cfg.ghBranch)}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ sha: newCommitData.sha })
    }
  );
  if (!patchRes.ok) {
    const txt = await patchRes.text().catch(() => '');
    throw new Error(`GitHub ref update error (${patchRes.status}): ${txt.slice(0, 140)}`);
  }
  return newCommitData.sha;
}

export async function onRequestGet({ request, env }) {
  const isAdmin = await verifyAdminToken(request, env);
  if (!isAdmin) return json({ ok: false, error: 'Unauthorized' }, 401);

  const cfg = getGitHubConfig(env);
  if (!cfg) {
    return json({
      ok: false,
      code: 'GITHUB_NOT_CONFIGURED',
      error: 'ยังไม่ได้ตั้งค่า GITHUB_TOKEN / GITHUB_REPO ใน Cloudflare Environment Variables'
    }, 501);
  }

  try {
    const [{ files }, record] = await Promise.all([
      listRepoAssets(cfg),
      env.DB ? readSiteStateRecord(env.DB) : Promise.resolve({ state: null })
    ]);
    const usedSet = collectUsedAssetPaths(record?.state);
    const unused = files.filter(f => !usedSet.has(f.path));
    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    const unusedBytes = unused.reduce((s, f) => s + f.size, 0);
    return json({
      ok: true,
      totalCount: files.length,
      totalBytes,
      usedCount: files.length - unused.length,
      unusedCount: unused.length,
      unusedBytes,
      unused: unused.map(({ path, name, size }) => ({ path, name, size }))
    });
  } catch (err) {
    return json({ ok: false, error: err?.message || 'Scan failed' }, 502);
  }
}

export async function onRequestPost({ request, env }) {
  const isAdmin = await verifyAdminToken(request, env);
  if (!isAdmin) return json({ ok: false, error: 'Unauthorized' }, 401);

  const cfg = getGitHubConfig(env);
  if (!cfg) {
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

  const rawPaths = Array.isArray(body?.paths) ? body.paths : [];
  const requested = [...new Set(rawPaths.map(normalizeAssetPath).filter(Boolean))];
  if (!requested.length) {
    return json({ ok: true, deleted: [], skipped: [] });
  }

  try {
    const [{ files }, record] = await Promise.all([
      listRepoAssets(cfg),
      env.DB ? readSiteStateRecord(env.DB) : Promise.resolve({ state: null })
    ]);
    const existingSet = new Set(files.map(f => f.path));
    const usedSet = collectUsedAssetPaths(record?.state);

    const safeToDelete = [];
    const skipped = [];
    for (const p of requested) {
      if (!existingSet.has(p)) {
        skipped.push({ path: p, reason: 'not_found' });
      } else if (usedSet.has(p)) {
        skipped.push({ path: p, reason: 'still_referenced' });
      } else {
        safeToDelete.push(p);
      }
    }

    if (!safeToDelete.length) {
      return json({ ok: true, deleted: [], skipped });
    }

    const msg = safeToDelete.length === 1
      ? `chore: delete unused media ${safeToDelete[0].slice('assets/'.length)}`
      : `chore: cleanup ${safeToDelete.length} unused media files`;
    const commitSha = await deleteRepoPathsBatch(cfg, safeToDelete, msg);

    return json({
      ok: true,
      deleted: safeToDelete,
      skipped,
      commitSha
    });
  } catch (err) {
    return json({ ok: false, error: err?.message || 'Delete failed' }, 502);
  }
}
