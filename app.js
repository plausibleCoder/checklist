import {
  deriveKey, seal, unseal, emptyState, cleanState, mergeState, sameState, makeRemote,
  daysUntil, sayDays, niceDate,
} from './lib.js';

const PLAN_URL = 'plan.enc.json';
const REMOTE = { owner: 'plausibleCoder', repo: 'checklist-data', path: 'progress.json' };
const LS = { plan: 'checklist.plan', state: 'checklist.state', token: 'checklist.key', look: 'checklist.look', hide: 'checklist.hide' };

const $ = (id) => document.getElementById(id);
const now = () => new Date().toISOString();

// Every piece of text goes in as text, never as HTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'data') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
// Keeps short codes such as "A-12" on one line.
const say = (text) => String(text).split(/(\b[A-Z]{1,3}-\d+[A-Z]?\b)/).filter(Boolean)
  .map((x) => (/^[A-Z]{1,3}-\d+[A-Z]?$/.test(x) ? h('span', { class: 'nb' }, x) : x));
const outLink = (label, url) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, say(label));

// ---- small storage helpers ---------------------------------------------------
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { /* storage is blocked */ } },
};
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

function keyDb(mode, act) {
  return new Promise((ok, no) => {
    const open = indexedDB.open('checklist', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => no(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('keys', mode);
      const req = act(tx.objectStore('keys'));
      tx.oncomplete = () => { open.result.close(); ok(req.result); };
      tx.onerror = tx.onabort = () => { open.result.close(); no(tx.error); };
    };
  });
}
const savedKey = {
  get: () => keyDb('readonly', (s) => s.get('main')).catch(() => null),
  set: (k) => keyDb('readwrite', (s) => s.put(k, 'main')).catch(() => null),
  del: () => keyDb('readwrite', (s) => s.delete('main')).catch(() => null),
};

// ---- app state -----------------------------------------------------------------
let envelope = null;
let key = null;
let plan = null;
let state = emptyState();
let remote = null;
let tasks = [];
const taskOf = (id) => tasks.find((t) => t.id === id);
const statusOf = (id) => state.tasks[id]?.s ?? 'todo';

// ---- the seal: one curve for each task --------------------------------------------
const NS = 'http://www.w3.org/2000/svg';
const sv = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
function drawSeal(box, n, name) {
  const lobes = 9;
  let d = '';
  for (let a = 0; a <= 360; a += 2) {
    const t = (a * Math.PI) / 180;
    const r = 158 + 38 * Math.cos(lobes * t);
    d += `${a ? 'L' : 'M'}${(200 + r * Math.cos(t)).toFixed(1)} ${(200 + r * Math.sin(t)).toFixed(1)}`;
  }
  const svg = sv('svg', { viewBox: '0 0 400 400', focusable: 'false' });
  const defs = sv('defs', {});
  defs.append(sv('path', { id: name, d: `${d}Z`, pathLength: 1 }));
  svg.append(defs);
  // Spread the curves so a half-finished seal still looks even.
  let step = Math.max(1, Math.round(n * 0.382));
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  while (gcd(step, n) !== 1) step += 1;
  const petals = [];
  for (let i = 0; i < n; i += 1) {
    const slot = (i * step) % n;
    const use = sv('use', { href: `#${name}`, class: 'petal', transform: `rotate(${((360 * slot) / (n * lobes)).toFixed(3)} 200 200)` });
    petals.push(use);
    svg.append(use);
  }
  box.replaceChildren(svg);
  return petals;
}
let petals = [];

// ---- opening and locking -------------------------------------------------------------
function show(view) { document.body.dataset.view = view; }

async function fetchPlan() {
  try {
    const r = await fetch(PLAN_URL, { cache: 'no-cache' });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    if (!j?.kdf?.salt || !j.data) throw new Error('bad plan file');
    store.set(LS.plan, JSON.stringify(j));
    return j;
  } catch {
    return parse(store.get(LS.plan)); // offline: use the last copy
  }
}

async function start() {
  drawSeal($('cover-seal'), 14, 'wave-cover');
  applyLook(store.get(LS.look) ?? 'auto');
  if (!globalThis.crypto?.subtle) {
    show('locked');
    $('cover-say').textContent = 'This browser is too old to open the list. Try Chrome or Safari.';
    return;
  }
  envelope = await fetchPlan();
  if (!envelope) {
    show('locked');
    $('cover-say').textContent = "The list didn't load. Check your internet and reload the page.";
    return;
  }
  const kept = await savedKey.get();
  if (kept) {
    try { await enter(kept); return; } catch { await savedKey.del(); }
  }
  show('locked');
  $('cover-say').textContent = 'This list is private.';
  $('unlock').hidden = false;
}

async function enter(k) {
  const opened = await unseal(k, envelope, 'plan-v1'); // throws when the passphrase is wrong
  key = k;
  plan = opened;
  tasks = plan.stages.flatMap((s) => s.tasks);
  state = emptyState();
  const box = parse(store.get(LS.state));
  if (box) { try { state = cleanState(await unseal(key, box, 'state-v1')); } catch { /* saved under an old passphrase */ } }
  const tok = parse(store.get(LS.token));
  remote = null;
  if (tok) { try { remote = makeRemote({ ...REMOTE, token: await unseal(key, tok, 'token-v1') }); } catch { store.del(LS.token); } }
  build();
  $('app').hidden = false;
  show('open');
  route();
  paintSync(remote ? 'busy' : 'local');
  if (remote) sync();
}

$('unlock').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('open');
  $('unlock-msg').textContent = '';
  btn.disabled = true;
  btn.textContent = 'Opening…';
  try {
    const k = await deriveKey($('pass').value, envelope.kdf.salt, envelope.kdf.iterations);
    await enter(k);
    if ($('keep').checked) await savedKey.set(k);
    $('pass').value = '';
    $('plan-h').focus({ preventScroll: true });
  } catch (err) {
    if (err?.name !== 'OperationError') console.error(err);
    $('unlock-msg').textContent = err?.name === 'OperationError'
      ? "That passphrase doesn't match. Check each word and try again."
      : 'Something went wrong while opening the list. Reload the page and try again.';
    $('pass').focus();
    $('pass').select();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Open';
  }
});

$('show').addEventListener('click', () => {
  const p = $('pass');
  const on = p.type === 'password';
  p.type = on ? 'text' : 'password';
  $('show').textContent = on ? 'Hide' : 'Show';
  $('show').setAttribute('aria-pressed', String(on));
  p.focus();
});

$('lock').addEventListener('click', async () => {
  await flush();
  await savedKey.del();
  location.hash = '';
  location.reload();
});

// ---- saving ------------------------------------------------------------------------------
let saving = Promise.resolve();
function saveLocal() {
  const snap = state;
  saving = saving.then(async () => {
    if (!store.set(LS.state, JSON.stringify(await seal(key, snap, 'state-v1')))) {
      paintSync('bad', "This device can't save. Free some space or leave private browsing.");
    }
  });
  return saving;
}

let timer = 0;
let why = [];
let running = null;
let again = false;

function changed(reason) {
  saveLocal();
  why.push(reason);
  if (!remote) { paintSync('local'); return; }
  paintSync('busy');
  clearTimeout(timer);
  timer = setTimeout(sync, 1200);
}

function flush() {
  if (!remote || !why.length) return saving;
  clearTimeout(timer);
  return Promise.all([saving, sync(true)]);
}

async function sync(keepalive = false) {
  clearTimeout(timer);
  if (!remote) return;
  if (running) { again = true; await running; return; }
  running = (async () => {
    const reasons = why;
    why = [];
    paintSync('busy');
    try {
      const message = reasons.length ? [...new Set(reasons)].slice(0, 6).join('; ') : 'Progress';
      const merged = await remote.sync(() => state, message, keepalive === true);
      const next = mergeState(state, merged); // keeps anything ticked while we were waiting
      if (!sameState(next, state)) { state = next; await saveLocal(); repaint(); }
      paintSync('ok');
    } catch (e) {
      why = [...reasons, ...why];
      const say = {
        'key-expired': 'GitHub key expired. Make a new one in Settings.',
        'key-refused': 'GitHub refused the key. Check it in Settings.',
        'not-found': "The key can't see the progress folder. Check Settings.",
        damaged: "The shared file can't be read. Your copy here is safe.",
        busy: 'GitHub is busy. Will try again.',
      }[e.code];
      if (say) paintSync('bad', say); else paintSync('later');
    }
  })();
  await running;
  running = null;
  if (again) { again = false; await sync(); }
}

function paintSync(kind, text) {
  const el = $('sync');
  el.dataset.state = kind;
  $('sync-text').textContent = text ?? {
    local: 'Saved on this device', busy: 'Saving…', ok: 'Saved and shared', later: 'Saved here. Will share when online',
  }[kind];
}

addEventListener('online', () => { if (key) sync(); });
document.addEventListener('visibilitychange', () => {
  if (!key) return;
  if (document.visibilityState === 'hidden') flush(); else if (remote) sync();
});

// ---- building the pages ----------------------------------------------------------------------
function build() {
  $('brand').textContent = plan.title;
  document.title = 'Checklist';
  petals = drawSeal($('seal'), tasks.length, 'wave-main');
  $('stages').replaceChildren(...plan.stages.map(stageEl));
  $('hide-done').checked = store.get(LS.hide) === '1';
  buildCases();
  buildSettings();
  repaint();
}

function stageEl(s) {
  return h('section', { class: 'stage', id: `stage-${s.id}`, 'aria-labelledby': `h-${s.id}` },
    h('div', { class: 'stage-top' },
      h('h3', { id: `h-${s.id}` }, say(s.title)),
      h('p', { class: 'stage-n', id: `n-${s.id}` })),
    s.say ? h('p', { class: 'stage-say' }, say(s.say)) : null,
    h('ul', { class: 'sheet', id: `list-${s.id}` }, s.tasks.map(taskEl)),
    h('p', { class: 'sheet empty', id: `empty-${s.id}`, hidden: true }, 'All finished here.'));
}

function taskEl(t) {
  const detail = h('div', { class: 'detail', id: `d-${t.id}`, hidden: true });
  const more = h('button', { type: 'button', class: 'more', id: `m-${t.id}`, 'aria-expanded': 'false', 'aria-controls': `d-${t.id}`, on: { click: () => toggle(t.id) } },
    h('span', { class: 't' }, say(t.title)), h('span', { class: 'm', id: `meta-${t.id}` }));
  const box = h('input', { type: 'checkbox', id: `c-${t.id}`, 'aria-label': `Done: ${t.title}`, on: { change: (e) => setStatus(t.id, e.target.checked ? 'done' : 'todo') } });
  return h('li', { class: 'task', id: `t-${t.id}`, data: { s: 'todo' } },
    h('div', { class: 'row' }, h('label', { class: 'tick' }, box), more, h('span', { class: 'stamp', id: `st-${t.id}`, hidden: true, 'aria-hidden': 'true' })),
    detail);
}

function fillDetail(t) {
  const box = $(`d-${t.id}`);
  if (box.childElementCount) return;
  box.append(
    h('div', {}, h('h4', {}, 'Why it matters'), h('p', {}, say(t.why))),
    h('div', {}, h('h4', {}, 'What to do'), h('ol', { class: 'steps' }, t.steps.map((x) => h('li', {}, h('span', {}, say(x)))))),
  );
  if (t.message) {
    const ok = h('span', { class: 'msg ok', role: 'status' });
    box.append(h('div', { class: 'slip' },
      h('h4', {}, t.message.label),
      h('p', {}, t.message.text),
      h('button', { type: 'button', class: 'btn', on: { click: async () => { ok.textContent = (await copy(t.message.text)) ? ' Copied' : " Couldn't copy. Press and hold the text instead."; } } }, 'Copy message'), ok));
  }
  if (t.links?.length) box.append(h('div', { class: 'links' }, h('h4', {}, 'Useful links'), t.links.map((l) => h('div', {}, outLink(l.label, l.url)))));
  box.append(
    h('div', {}, h('button', { type: 'button', class: 'btn', id: `w-${t.id}`, 'aria-pressed': 'false', on: { click: () => setStatus(t.id, statusOf(t.id) === 'waiting' ? 'todo' : 'waiting') } }, "I've asked, now waiting")),
    h('div', { class: 'note' },
      h('label', { for: `note-${t.id}` }, 'Your note'),
      h('textarea', { id: `note-${t.id}`, rows: 2, placeholder: 'What happened, who said what, and when', on: { input: (e) => setNote(t.id, e.target.value) } })),
  );
  paintTask(t.id);
}

function toggle(id, open) {
  const t = taskOf(id);
  const btn = $(`m-${id}`);
  const to = open ?? btn.getAttribute('aria-expanded') !== 'true';
  if (to) fillDetail(t);
  btn.setAttribute('aria-expanded', String(to));
  $(`d-${id}`).hidden = !to;
}

function setStatus(id, s) {
  if (statusOf(id) === s) return;
  state = { ...state, tasks: { ...state.tasks, [id]: { ...state.tasks[id], s, sAt: now() } } };
  repaint(s === 'done' ? id : null);
  const done = tasks.filter((t) => statusOf(t.id) === 'done').length;
  $('say').textContent = s === 'done' ? `Done. ${done} of ${tasks.length} finished.` : s === 'waiting' ? 'Marked as waiting.' : 'Back on the list.';
  if (s === 'done') navigator.vibrate?.(12);
  changed(`${{ done: 'Done', waiting: 'Waiting', todo: 'Reopened' }[s]}: ${taskOf(id).title}`);
}

function setNote(id, n) {
  state = { ...state, tasks: { ...state.tasks, [id]: { ...state.tasks[id], n, nAt: now() } } };
  changed(`Note: ${taskOf(id).title}`);
}

// ---- painting ---------------------------------------------------------------------------------------
function paintTask(id, fresh) {
  const t = taskOf(id);
  const rec = state.tasks[id] ?? {};
  const s = statusOf(id);
  $(`t-${id}`).dataset.s = s;
  $(`c-${id}`).checked = s === 'done';
  const stamp = $(`st-${id}`);
  stamp.hidden = s !== 'done';
  if (s === 'done') stamp.replaceChildren('DONE', h('small', {}, niceDate(localDay(rec.sAt), false))); // the day it was ticked
  stamp.classList.toggle('fresh', Boolean(fresh));
  const meta = $(`meta-${id}`);
  const bits = [];
  if (s === 'waiting') bits.push(`Waiting since ${niceDate(localDay(rec.sAt), false)}`);
  if (s !== 'done' && t.by) {
    const n = daysUntil(t.by);
    bits.push(h('span', { class: n <= 7 ? 'late' : '' }, `By ${niceDate(t.by, false)}, ${n < 0 ? `${-n} ${n === -1 ? 'day' : 'days'} late` : sayDays(n)}`));
  }
  if (s === 'todo' && t.time) bits.push(t.time);
  meta.replaceChildren(...bits.flatMap((b, i) => (i ? [' · ', b] : [b])));
  meta.hidden = !bits.length;
  const w = $(`w-${id}`);
  if (w) { w.setAttribute('aria-pressed', String(s === 'waiting')); w.hidden = s === 'done'; }
  const note = $(`note-${id}`);
  if (note && document.activeElement !== note && note.value !== (rec.n ?? '')) note.value = rec.n ?? '';
}
const localDay = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function repaint(freshId = null) {
  const hide = $('hide-done').checked;
  tasks.forEach((t, i) => {
    paintTask(t.id, t.id === freshId);
    const done = statusOf(t.id) === 'done';
    petals[i].classList.toggle('inked', done);
    petals[i].classList.toggle('fresh', done && t.id === freshId);
    $(`t-${t.id}`).hidden = hide && done && t.id !== freshId;
  });
  const done = tasks.filter((t) => statusOf(t.id) === 'done').length;
  $('count-n').textContent = done;
  $('count-of').textContent = `of ${tasks.length} done`;
  for (const s of plan.stages) {
    const d = s.tasks.filter((t) => statusOf(t.id) === 'done').length;
    $(`n-${s.id}`).textContent = `${d} of ${s.tasks.length} done`;
    const none = s.tasks.every((t) => $(`t-${t.id}`).hidden);
    $(`list-${s.id}`).hidden = none;
    $(`empty-${s.id}`).hidden = !none;
  }
  paintNext();
  paintDates();
  paintNews();
  for (const c of plan.cases.items) paintCase(c.id);
  paintSets();
}

function paintNext() {
  const box = $('next');
  const t = tasks.find((x) => statusOf(x.id) === 'todo');
  if (!t) {
    delete box.dataset.id;
    const waiting = tasks.filter((x) => statusOf(x.id) === 'waiting').length;
    box.replaceChildren(h('p', { class: 'tag' }, 'Right now'),
      h('h2', {}, waiting ? 'Nothing to do but wait' : 'Everything here is finished'),
      h('p', { class: 'why' }, waiting ? `You're waiting on ${waiting} ${waiting === 1 ? 'answer' : 'answers'}. A polite reminder each week is fine.` : 'Tell me, and I will add the next stage.'));
    return;
  }
  if (box.dataset.id === t.id && box.childElementCount) return; // keep keyboard focus steady
  box.dataset.id = t.id;
  box.replaceChildren(...[
    h('p', { class: 'tag' }, 'Do this next'),
    h('h2', {}, say(t.title)),
    h('p', { class: 'why' }, say(t.why)),
    t.by ? h('p', { class: 'when' }, `By ${niceDate(t.by)}${t.time ? `. Takes ${t.time}` : ''}`) : t.time ? h('p', { class: 'when' }, `Takes ${t.time}`) : null,
    h('div', { class: 'acts' },
      h('button', { type: 'button', class: 'how', on: { click: () => goTo(t.id) } }, 'Show me how'),
      h('button', { type: 'button', class: 'do', on: { click: () => { setStatus(t.id, 'done'); $('next').querySelector('button')?.focus(); } } }, 'Mark as done')),
  ].filter(Boolean));
}

function goTo(id) {
  if ($(`t-${id}`).hidden) $(`t-${id}`).hidden = false;
  toggle(id, true);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  $(`t-${id}`).scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  $(`m-${id}`).focus({ preventScroll: true });
}

function paintDates() {
  $('dates').replaceChildren(...plan.dates.filter((d) => daysUntil(d.date) >= 0).slice(0, 3).map((d) => {
    const n = daysUntil(d.date);
    return h('li', { class: n <= 60 ? 'soon' : '' }, h('span', { class: 'n' }, sayDays(n)), h('span', { class: 'l' }, `${niceDate(d.date)}. `, say(d.label)));
  }));
}

function paintNews() {
  const n = plan.news.find((x) => !state.seen[x.id]);
  const box = $('news');
  box.hidden = !n;
  if (!n) return;
  box.replaceChildren(h('p', {}, h('b', {}, `${niceDate(n.date, false)}: `), say(n.text)),
    h('button', { type: 'button', on: { click: () => { state = { ...state, seen: { ...state.seen, [n.id]: now() } }; paintNews(); changed('Read an update'); } } }, 'Got it'));
}

$('hide-done').addEventListener('change', (e) => { store.set(LS.hide, e.target.checked ? '1' : '0'); repaint(); });

// ---- cases ------------------------------------------------------------------------------------------------
// A set is a group of cases with its own heading and words. A plan without sets is shown as one group.
const WORDS = { facts: 'The case', rules: 'What the rules say', why: 'Why? Point to the words in the rule.' };
const caseSets = () => {
  const { sets, items } = plan.cases;
  if (!sets) return [{ id: 'all', title: '', intro: [], words: WORDS, items }];
  return sets.map((s) => ({ ...s, words: { ...WORDS, ...s.words }, items: items.filter((c) => c.set === s.id) }));
};

function buildCases() {
  $('cases-h').textContent = plan.cases.title;
  $('cases-intro').replaceChildren(...plan.cases.intro.map((p) => h('p', {}, p)));
  $('cases').replaceChildren(...caseSets().map((s) => h('section', { class: 'set' },
    s.title ? h('div', { class: 'listhead' }, h('h2', {}, s.title), h('span', { class: 'set-n', id: `sn-${s.id}` })) : null,
    s.intro.map((p) => h('p', { class: 'set-p' }, say(p))),
    s.items.map((c, i) => buildCase(c, i, s.words)))));
}

function buildCase(c, i, words) {
  const body = h('div', { class: 'case-body', id: `cb-${c.id}`, hidden: true });
  const head = h('button', { type: 'button', class: 'case-head', id: `ch-${c.id}`, 'aria-expanded': 'false', 'aria-controls': `cb-${c.id}`,
    on: { click: () => {
      const to = head.getAttribute('aria-expanded') !== 'true';
      if (to && !body.childElementCount) { fillCase(c, body, words); paintCase(c.id); }
      head.setAttribute('aria-expanded', String(to));
      body.hidden = !to;
    } } },
  h('span', {}, h('span', { class: 't' }, `${i + 1}. ${c.title}`), h('span', { class: 'm' }, c.hard)),
  h('span', { class: 'st', id: `cs-${c.id}` }));
  return h('article', { class: 'case sheet', id: `case-${c.id}`, data: { s: 'todo' } }, h('h3', { class: 'plain' }, head), body);
}

function fillCase(c, body, words) {
  const msg = h('p', { class: 'msg', id: `cm-${c.id}`, role: 'status' });
  const form = h('form', { class: 'case-form', on: { submit: (e) => {
    e.preventDefault();
    const pick = form.querySelector('input[type=radio]:checked');
    const r = $(`cr-${c.id}`).value.trim();
    msg.classList.remove('ok');
    if (!pick) { msg.textContent = 'Choose an answer first.'; return; }
    if (r.length < 10) { msg.textContent = 'Write one line on why. Your reason is the valuable part.'; $(`cr-${c.id}`).focus(); return; }
    state = { ...state, cases: { ...state.cases, [c.id]: { c: Number(pick.value), r, at: now() } } };
    paintCase(c.id);
    msg.classList.add('ok');
    msg.textContent = 'Saved. You can change it later.';
    paintSets();
    changed(`Answered: ${c.title}`);
  } } },
  h('fieldset', { class: 'opts' }, h('legend', {}, c.question),
    c.options.map((o, i) => h('label', {}, h('input', { type: 'radio', name: `pick-${c.id}`, value: String(i) }), h('span', {}, o)))),
  h('div', { class: 'note' }, h('label', { for: `cr-${c.id}` }, words.why), h('textarea', { id: `cr-${c.id}`, rows: 3 })),
  h('div', {}, h('button', { type: 'submit', class: 'btn solid' }, 'Save my answer')), msg);
  body.append(
    h('section', {}, h('h4', {}, words.facts), h('ul', { class: 'facts' }, c.facts.map((f) => h('li', {}, say(f))))),
    h('section', {}, h('h4', {}, words.rules), h('div', { class: 'rules' }, c.rules.map((r) => h('blockquote', {}, h('p', {}, r.quote), h('cite', {}, `${r.source}, ${r.where}. `, outLink('Open the document', r.url)))))),
    form,
  );
}

function paintSets() {
  if (!plan.cases.sets) return;
  for (const s of caseSets()) $(`sn-${s.id}`).textContent = `${s.items.filter((c) => state.cases[c.id]?.c !== undefined).length} of ${s.items.length} answered`;
}

function paintCase(id) {
  const rec = state.cases[id];
  const answered = rec?.c !== undefined;
  $(`case-${id}`).dataset.s = answered ? 'done' : 'todo';
  $(`cs-${id}`).textContent = answered ? 'Answered' : 'To answer';
  const r = $(`cr-${id}`);
  if (!r || !answered) return;
  if (document.activeElement !== r) r.value = rec.r ?? '';
  const pick = document.querySelector(`input[name="pick-${id}"][value="${Number(rec.c)}"]`);
  if (pick && !document.querySelector(`#case-${id} form:focus-within`)) pick.checked = true;
}

// ---- settings --------------------------------------------------------------------------------------------------
function buildSettings() {
  const q = new URLSearchParams({ name: 'Checklist progress', description: 'Lets my checklist page save progress to one private repository', expires_in: '366', contents: 'write' });
  $('key-link').href = `https://github.com/settings/personal-access-tokens/new?${q}`;
  $('repo-name').textContent = REMOTE.repo;
  paintConnect();
}

function paintConnect() {
  $('connect').hidden = Boolean(remote);
  $('connected').hidden = !remote;
  $('share-say').textContent = remote
    ? 'This device is connected. Every tick and note is sent to your private folder, so your other devices and I can see it.'
    : "Connect once on each device. After that, every tick and note is sent to your private folder, so your other devices and I can see it.";
}

$('key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('key').value.trim();
  const msg = $('key-msg');
  msg.classList.remove('ok');
  if (!/^github_pat_[A-Za-z0-9_]{20,}$/.test(token)) { msg.textContent = 'That is not the right kind of key. It should start with github_pat_.'; return; }
  $('key-save').disabled = true;
  msg.textContent = '';
  try {
    const r = makeRemote({ ...REMOTE, token });
    await r.read();
    store.set(LS.token, JSON.stringify(await seal(key, token, 'token-v1')));
    remote = r;
    $('key').value = '';
    paintConnect();
    await sync();
    $('sync-now').focus();
  } catch (err) {
    msg.textContent = {
      'key-expired': 'GitHub says this key is not valid. Copy it again, or make a new one.',
      'not-found': `The key works, but it can't open ${REMOTE.repo}. In step 2, pick that repository.`,
      'key-refused': 'GitHub refused this key. Make a new one with the link above.',
    }[err.code] ?? "Couldn't reach GitHub. Check your internet and try again.";
  } finally {
    $('key-save').disabled = false;
  }
});
$('sync-now').addEventListener('click', () => sync());
$('disconnect').addEventListener('click', () => { store.del(LS.token); remote = null; paintConnect(); paintSync('local'); });

async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

function progressText() {
  const pick = (s) => tasks.filter((t) => statusOf(t.id) === s);
  const line = (t) => { const r = state.tasks[t.id] ?? {}; return `- ${t.title}${r.sAt ? ` (${niceDate(localDay(r.sAt))})` : ''}${r.n ? `\n  Note: ${r.n.replace(/\s+/g, ' ')}` : ''}`; };
  const out = [`My progress, ${niceDate(localDay(now()))}: ${pick('done').length} of ${tasks.length} done`];
  if (pick('done').length) out.push('', 'Done', ...pick('done').map(line));
  if (pick('waiting').length) out.push('', 'Waiting', ...pick('waiting').map(line));
  const noted = pick('todo').filter((t) => state.tasks[t.id]?.n);
  if (noted.length) out.push('', 'Not done, with notes', ...noted.map(line));
  const cases = plan.cases.items.filter((c) => state.cases[c.id]?.c !== undefined);
  if (cases.length) out.push('', 'My answers', ...cases.map((c) => `- ${c.title}: ${c.options[state.cases[c.id].c]}\n  Why: ${state.cases[c.id].r.replace(/\s+/g, ' ')}`));
  return out.join('\n');
}
$('copy-progress').addEventListener('click', async () => {
  const text = progressText();
  const box = $('copy-box');
  if (await copy(text)) { $('copy-msg').textContent = 'Copied. Paste it into our chat.'; box.hidden = true; return; }
  $('copy-msg').textContent = 'Select this text and copy it.';
  box.hidden = false; box.value = text; box.focus(); box.select();
});

function applyLook(look) {
  if (look === 'auto') delete document.documentElement.dataset.look; else document.documentElement.dataset.look = look;
  for (const r of document.querySelectorAll('input[name="look"]')) r.checked = r.value === look;
}
for (const r of document.querySelectorAll('input[name="look"]')) r.addEventListener('change', () => { store.set(LS.look, r.value); applyLook(r.value); });

// ---- pages ---------------------------------------------------------------------------------------------------------
function route() {
  const want = location.hash.slice(1);
  const page = ['plan', 'cases', 'settings'].includes(want) ? want : 'plan';
  for (const v of ['plan', 'cases', 'settings']) $(`view-${v}`).hidden = v !== page;
  for (const a of document.querySelectorAll('.tabs a')) { if (a.dataset.tab === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  return page;
}
addEventListener('hashchange', () => { if (!key) return; const p = route(); scrollTo(0, 0); $(`${p}-h`).focus({ preventScroll: true }); });

start();
