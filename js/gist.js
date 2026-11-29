// Secret GitHub Gist sync. Only ever sends the run JSON and (optionally) the
// base64 .sav. Never ROMs, save states, API keys or the GitHub token itself.
const API = 'https://api.github.com';
const RUN_FILE = 'gba-run.json';
const SAV_FILE = 'sram.sav.b64';
const ALLOWED_FILES = new Set([RUN_FILE, SAV_FILE]);
const MAX_SAV_BYTES = 256 * 1024;

export function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromBase64(b64) {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function assertSafeRun(run) {
  const text = JSON.stringify(run);
  if (/(sk-ant-|AIza[0-9A-Za-z_-]{20}|ghp_|github_pat_)/.test(text)) {
    throw new Error('Run data looks like it contains an API key or token; refusing to sync.');
  }
  return text;
}

async function gh(token, path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    const msg = await res.json().then((j) => j.message).catch(() => res.statusText);
    throw new Error(`GitHub ${res.status}: ${msg}`);
  }
  return res.json();
}

/** Creates or updates the secret gist. Returns the gist id. */
export async function pushGist({ token, gistId, run, sav }) {
  if (!token) throw new Error('Add a GitHub token with the "gist" scope first.');
  const files = { [RUN_FILE]: { content: assertSafeRun(run) } };
  if (sav) {
    if (sav.length > MAX_SAV_BYTES) throw new Error('Save file is unexpectedly large; not syncing it.');
    files[SAV_FILE] = { content: toBase64(sav) };
  }
  for (const name of Object.keys(files)) if (!ALLOWED_FILES.has(name)) throw new Error(`Refusing to sync ${name}`);

  const body = JSON.stringify({ description: `GBA run tracker: ${run.name}`, files, ...(gistId ? {} : { public: false }) });
  const gist = gistId
    ? await gh(token, `/gists/${encodeURIComponent(gistId)}`, { method: 'PATCH', body })
    : await gh(token, '/gists', { method: 'POST', body });
  return gist.id;
}

async function fileContent(token, file) {
  if (!file) return null;
  if (!file.truncated) return file.content;
  const res = await fetch(file.raw_url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Could not download ${file.filename}`);
  return res.text();
}

export async function pullGist({ token, gistId }) {
  if (!token || !gistId) throw new Error('Token and Gist ID are required.');
  const gist = await gh(token, `/gists/${encodeURIComponent(gistId)}`);
  const runText = await fileContent(token, gist.files[RUN_FILE]);
  if (!runText) throw new Error(`Gist has no ${RUN_FILE}`);
  const run = JSON.parse(runText);
  if (run.schema !== 1) throw new Error('Unrecognised run format');
  const savText = await fileContent(token, gist.files[SAV_FILE]);
  return { run, sav: savText ? fromBase64(savText) : null, updatedAt: gist.updated_at };
}
