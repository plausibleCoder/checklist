// Shared helpers. Runs in the browser and in Node (for the build and the tests).

const enc = new TextEncoder();
const dec = new TextDecoder();

export const toB64 = (bytes) => {
  const u = new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
export const fromB64 = (s) => Uint8Array.from(atob(String(s).replace(/\s+/g, '')), (c) => c.charCodeAt(0));

// "Word word", "word-word" and " WORD  WORD " are the same passphrase.
export const tidyPassphrase = (s) =>
  String(s).normalize('NFKC').toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');

export async function deriveKey(passphrase, saltB64, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(tidyPassphrase(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false, // the key can be used, but never read back out of the browser
    ['encrypt', 'decrypt'],
  );
}

export async function seal(key, value, purpose) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(purpose) }, key, enc.encode(JSON.stringify(value)),
  );
  return { iv: toB64(iv), data: toB64(data) };
}

export async function unseal(key, box, purpose) {
  const data = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(box.iv), additionalData: enc.encode(purpose) }, key, fromB64(box.data),
  );
  return JSON.parse(dec.decode(data));
}

export const textToB64 = (s) => toB64(enc.encode(s));
export const b64ToText = (s) => dec.decode(fromB64(s));

// ---- progress -------------------------------------------------------------

export const emptyState = () => ({ v: 1, tasks: {}, cases: {}, seen: {} });

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

export function cleanState(raw) {
  const s = emptyState();
  if (!isObj(raw)) return s;
  for (const group of ['tasks', 'cases', 'seen']) {
    if (!isObj(raw[group])) continue;
    for (const [id, v] of Object.entries(raw[group])) {
      if (id === '__proto__') continue;
      if (group === 'seen' ? typeof v === 'string' : isObj(v)) s[group][id] = v;
    }
  }
  return s;
}

// The later change wins, separately for each part of each task, so ticking a box on
// the phone never wipes a note typed on the laptop.
const later = (a, b, keys, stamp) => {
  const x = a?.[stamp] ?? '';
  const y = b?.[stamp] ?? '';
  const from = x === y
    ? (JSON.stringify(keys.map((k) => a?.[k] ?? null)) >= JSON.stringify(keys.map((k) => b?.[k] ?? null)) ? a : b)
    : (x > y ? a : b);
  const out = {};
  if (from?.[stamp]) {
    for (const k of keys) if (from[k] !== undefined) out[k] = from[k];
    out[stamp] = from[stamp];
  }
  return out;
};

export function mergeState(a, b) {
  const x = cleanState(a);
  const y = cleanState(b);
  const out = emptyState();
  for (const id of new Set([...Object.keys(x.tasks), ...Object.keys(y.tasks)])) {
    out.tasks[id] = {
      ...later(x.tasks[id], y.tasks[id], ['s'], 'sAt'),
      ...later(x.tasks[id], y.tasks[id], ['n'], 'nAt'),
    };
  }
  for (const id of new Set([...Object.keys(x.cases), ...Object.keys(y.cases)])) {
    out.cases[id] = later(x.cases[id], y.cases[id], ['c', 'r'], 'at');
  }
  for (const id of new Set([...Object.keys(x.seen), ...Object.keys(y.seen)])) {
    out.seen[id] = [x.seen[id] ?? '', y.seen[id] ?? ''].sort()[1];
  }
  return out;
}

const ordered = (v) => {
  if (Array.isArray(v)) return v.map(ordered);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordered(v[k])]));
};
export const stableText = (state) => JSON.stringify(ordered(cleanState(state)), null, 2) + '\n';
export const sameState = (a, b) => stableText(a) === stableText(b);

// ---- dates ----------------------------------------------------------------

export function daysUntil(isoDate, now = new Date()) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}

export function sayDays(n) {
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `${n} days left` : `${-n} days ago`;
}

export function niceDate(iso, withYear = true) {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

// ---- progress file in the private repository --------------------------------

// `send` has the same shape as fetch, so the tests can stand in for GitHub.
export function makeRemote({ owner, repo, path, token, send = (...a) => fetch(...a) }) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const fail = (code, status) => Object.assign(new Error(code), { code, status });
  const check = (r) => {
    if (r.ok) return;
    if (r.status === 401) throw fail('key-expired', 401);
    if (r.status === 403 || r.status === 429) throw fail('key-refused', r.status);
    if (r.status === 404) throw fail('not-found', 404);
    throw fail('server', r.status);
  };
  const read = async () => {
    const r = await send(url, { headers, cache: 'no-store' });
    check(r);
    const j = await r.json();
    let state;
    try { state = JSON.parse(b64ToText(j.content)); } catch { throw fail('damaged', 200); }
    return { sha: j.sha, state: cleanState(state) };
  };
  const write = async (state, sha, message, keepalive) => {
    const r = await send(url, {
      method: 'PUT', headers, keepalive, cache: 'no-store',
      body: JSON.stringify({ message, content: textToB64(stableText(state)), sha }),
    });
    if (r.status === 409 || r.status === 422) return false; // someone else saved first: read again and merge
    check(r);
    return true;
  };
  return {
    read,
    // Reads, merges and writes only when something changed. Returns the merged progress.
    async sync(getLocal, message, keepalive = false) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const remote = await read();
        const merged = mergeState(getLocal(), remote.state);
        if (sameState(merged, remote.state)) return merged;
        if (await write(merged, remote.sha, message, keepalive)) return merged;
      }
      throw fail('busy', 409);
    },
  };
}
