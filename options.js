/**
 * Fake Fullscreen / Theater Mode — options page logic
 * ================================================================
 * Plain DOM + ext.storage. DEFAULTS come from defaults.js.
 *
 * Settings model
 *   masterEnabled  global kill switch
 *   defaultEnabled run on sites that have no explicit rule
 *   siteRules      [{ domain, enabled }]  (most specific domain wins)
 *   + the various UI toggles / dimLevel
 */

'use strict';

/** Cross-browser API handle: Firefox/Zen expose `browser`, Chromium
 *  (Chrome, Brave, Edge, …) exposes `chrome` — both promise-based in MV3. */
const ext = globalThis.browser || globalThis.chrome;

/** Shared with the content script: defaults.js, loaded before this file. */
const DEFAULTS = globalThis.FFS_DEFAULTS;

const $ = (id) => document.getElementById(id);
const t = globalThis.FFS_t;

const CHECKBOXES = [
  'masterEnabled',
  'defaultEnabled',
  'preventNativeFullscreen',
  'canvasPlayers',
  'buttonEnabled',
  'buttonHoverOnly',
  'hideNativeControls',
  'clickOutsideExits',
  'theaterKeys',
  'rememberSite',
  'ambient',
];

/** The live settings object — mirrors exactly what we persist. */
// Deep copies: rule arrays are edited in place (push/splice), and must
// never alias the DEFAULTS arrays.
let state = structuredClone(DEFAULTS);

/** What storage holds, as far as this page knows: persist() writes only
 *  the keys that differ, so it can't undo changes made elsewhere. */
let saved = structuredClone(DEFAULTS);
let edits = 0;        // bumped by every persist()
let writing = 0;      // storage writes in flight
let refreshDue = false;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ------------------------------------------------------------------
 * Storage area: prefer sync (Firefox Sync), fall back to local.
 * ---------------------------------------------------------------- */

async function getStorageArea() {
  try {
    await ext.storage.sync.get({ __ffs_probe: null });
    return ext.storage.sync;
  } catch {
    return ext.storage.local;
  }
}

async function persist() {
  edits++;
  const patch = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (!same(state[key], saved[key])) patch[key] = structuredClone(state[key]);
  }
  Object.assign(saved, structuredClone(patch));
  writing++;
  try {
    if (Object.keys(patch).length) {
      const area = await getStorageArea();
      await area.set(patch);
    }
    flashStatus();
  } catch (err) {
    refreshDue = true; // not stored: show what really is
    throw err;
  } finally {
    writing--;
    if (!writing && refreshDue) refresh().catch(console.error);
  }
}

/**
 * Follow changes made elsewhere (the panel, the Z key, another device)
 * while this page is open. Waits for our own writes, and gives way to an
 * edit made while storage was being read.
 */
async function refresh() {
  if (writing) { refreshDue = true; return; }
  refreshDue = false;
  const at = edits;
  const area = await getStorageArea();
  const fresh = { ...DEFAULTS, ...(await area.get(DEFAULTS)) };
  if (at !== edits) {
    if (writing) refreshDue = true;
    else await refresh();
    return;
  }
  saved = structuredClone(fresh);
  if (same(fresh, state)) return;
  state = structuredClone(fresh);
  loadIntoForm();
}

/* ------------------------------------------------------------------
 * Domain parsing: accept hostnames, URLs, or pasted links.
 * "https://mail.Example.com/inbox" -> "mail.example.com"
 * ------------------------------------------------------------------ */

function normalizeDomain(text) {
  let d = String(text || '').trim().toLowerCase();
  if (!d) return '';
  if (!/^[a-z0-9.-]+$/.test(d)) {
    try { d = new URL(d.includes('://') ? d : 'https://' + d).hostname; }
    catch { return ''; }
  }
  return d.replace(/^\.+/, '').replace(/\.+$/, '');
}

/* ------------------------------------------------------------------
 * UI <-> state
 * ---------------------------------------------------------------- */

function updateDimLabel() {
  $('dimOut').textContent = t('optDimOut', Math.round($('dimLevel').value * 100));
}

function updateDefaultLabel() {
  $('defaultEnabledLabel').textContent = t(state.defaultEnabled ? 'optDefaultOn' : 'optDefaultOff');
}

/** Render the per-site rules list from state.siteRules. */
function renderRules() {
  const list = $('ruleList');
  list.innerHTML = '';

  for (let i = 0; i < state.siteRules.length; i++) {
    const rule = state.siteRules[i];

    const li = document.createElement('li');
    li.className = 'rule';

    const domain = document.createElement('span');
    domain.className = 'domain';
    domain.textContent = rule.domain;

    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.checked = !!rule.enabled;
    enabled.title = t('optRuleEnabledTip');
    enabled.addEventListener('change', () => {
      rule.enabled = enabled.checked;
      stateLabel.textContent = t(rule.enabled ? 'on' : 'off');
      persist();
    });

    const stateLabel = document.createElement('span');
    stateLabel.className = 'state';
    stateLabel.textContent = t(rule.enabled ? 'on' : 'off');

    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.type = 'button';
    remove.title = t('optRemoveRule');
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      state.siteRules.splice(i, 1);
      renderRules();
      persist();
    });

    li.append(domain, enabled, stateLabel, remove);
    list.appendChild(li);
  }
}

/** Render the per-site player-container rules. */
function renderHosts() {
  const list = $('hostList');
  list.replaceChildren();
  state.siteHosts.forEach((rule, i) => {
    const li = document.createElement('li');
    li.className = 'rule';

    const domain = document.createElement('span');
    domain.className = 'domain';
    domain.textContent = rule.domain;

    const kind = document.createElement('span');
    kind.className = 'kind';
    kind.textContent = rule.kind === 'video' ? t('kindVideo') : rule.kind;

    const target = document.createElement('span');
    target.className = 'target';
    target.textContent = rule.selector
      ? rule.selector
      : t(Math.abs(rule.levels) === 1 ? 'layers1' : 'layersN', `${rule.levels > 0 ? '+' : ''}${rule.levels}`);
    target.title = target.textContent;

    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.type = 'button';
    remove.title = t('optRemoveHostRule');
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      state.siteHosts.splice(i, 1);
      renderHosts();
      persist();
    });

    li.append(domain, kind, target, remove);
    list.appendChild(li);
  });
}

/** "+1" / "-2" → levels; anything else must be a valid CSS selector. */
function parseHostTarget(text) {
  const s = String(text || '').trim();
  if (!s) return { error: t('optErrEmpty') };
  if (/^[+-]?\d+$/.test(s)) {
    const levels = parseInt(s, 10);
    if (!levels) return { error: t('optErrZero') };
    if (Math.abs(levels) > 10) return { error: t('optErrFar') };
    return { levels };
  }
  try { document.createDocumentFragment().querySelector(s); } catch {
    return { error: t('optErrSelector', s) };
  }
  return { selector: s };
}

function addHost() {
  const domain = normalizeDomain($('hostDomain').value);
  const kind = $('hostKind').value;
  if (!domain) { $('hostDomain').focus(); return; }
  const parsed = parseHostTarget($('hostTarget').value);
  $('hostError').textContent = parsed.error || '';
  if (parsed.error) { $('hostTarget').focus(); return; }

  const rule = { domain, kind, ...parsed };
  // Replace this site's existing rule; put it first so it beats broader ones.
  state.siteHosts = [rule, ...state.siteHosts.filter((r) => !(r.domain === domain && r.kind === kind))];
  $('hostDomain').value = '';
  $('hostTarget').value = '';
  renderHosts();
  persist();
  $('hostDomain').focus();
}

function renderFit() {
  for (const b of $('fitMode').querySelectorAll('[data-fit]')) {
    b.setAttribute('aria-pressed', String(b.dataset.fit === state.fitMode));
  }
}

/** A read-only list entry: domain, what is stored for it, remove. */
function storedItem(domain, value, onRemove) {
  const li = document.createElement('li');
  li.className = 'rule';
  const name = document.createElement('span');
  name.className = 'domain';
  name.textContent = domain;
  const target = document.createElement('span');
  target.className = 'target';
  target.textContent = target.title = value;
  const remove = document.createElement('button');
  remove.className = 'remove';
  remove.type = 'button';
  remove.title = t('remove');
  remove.textContent = '×';
  remove.addEventListener('click', onRemove);
  li.append(name, target, remove);
  return li;
}

const FIT_LABEL = { contain: 'fitContain', cover: 'fitCover', fill: 'fitFill' };

function renderPrefs() {
  $('prefList').replaceChildren(...state.sitePrefs.map((p, i) => storedItem(
    p.domain,
    [p.fit && t(FIT_LABEL[p.fit]), p.speed && `${p.speed}×`].filter(Boolean).join(' · '),
    () => { state.sitePrefs.splice(i, 1); renderPrefs(); persist(); },
  )));
}

function renderDocks() {
  for (const b of $('dockSide').querySelectorAll('[data-side]')) {
    b.setAttribute('aria-pressed', String(b.dataset.side === state.dockSide));
  }
  $('dockList').replaceChildren(...state.siteDocks.map((d, i) => storedItem(
    d.domain, d.selector,
    () => { state.siteDocks.splice(i, 1); renderDocks(); persist(); },
  )));
}

/* ------------------------------------------------------------------
 * Theater keys editor
 * ---------------------------------------------------------------- */

const KEY_LABEL = {
  fit: 'fitTitle', slower: 'keySlower', faster: 'keyFaster', normal: 'keyNormal', pip: 'keyPip',
  zoomIn: 'keyZoomIn', zoomOut: 'keyZoomOut', zoomReset: 'keyZoomReset', dock: 'keyDock',
};
let listening = null; // the action waiting for its new key

/** Rows are built once, then updated in place: focus must survive. */
function buildKeys() {
  for (const action of Object.keys(KEY_LABEL)) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.id = `key-${action}`;
    label.textContent = t(KEY_LABEL[action]);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm';
    button.dataset.action = action;
    button.setAttribute('aria-describedby', label.id);
    button.addEventListener('click', () => {
      $('theaterKeyError').textContent = '';
      button.focus(); // a click alone doesn't focus buttons on macOS
      listenFor(action);
    });
    button.addEventListener('keydown', onKeyPicked);
    button.addEventListener('blur', () => { if (listening === action) listenFor(null); });
    li.append(label, button);
    $('theaterKeyList').append(li);
  }
}

function renderKeys() {
  const map = globalThis.FFS_keyMap(state.theaterKeyMap);
  for (const button of $('theaterKeyList').querySelectorAll('button')) {
    const { action } = button.dataset;
    const k = map[action];
    button.classList.toggle('listening', listening === action);
    button.textContent = listening === action ? t('optKeyPress') : k ? k.key.toUpperCase() : t('optKeyNone');
  }
}

function listenFor(action) {
  listening = action;
  renderKeys();
}

function onKeyPicked(e) {
  if (!listening || ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) return;
  if (e.key === 'Tab') return; // moves on; blur ends the listening
  e.preventDefault();
  $('theaterKeyError').textContent = '';
  if (e.key === 'Escape') { listenFor(null); return; }
  const map = globalThis.FFS_keyMap(state.theaterKeyMap);
  let next = null;
  if (e.key !== 'Backspace' && e.key !== 'Delete') {
    next = { code: e.code, key: e.key.toLowerCase() };
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || !globalThis.FFS_isKey(next)) {
      $('theaterKeyError').textContent = t('optKeyBad');
      return;
    }
    const taken = Object.keys(map).find((a) => a !== listening && map[a] &&
      (map[a].code === next.code || map[a].key === next.key));
    if (taken) {
      $('theaterKeyError').textContent = t('optKeyTaken', e.key.toUpperCase(), t(KEY_LABEL[taken]));
      return;
    }
  }
  state.theaterKeyMap = { ...map, [listening]: next };
  listenFor(null);
  persist();
}

function renderAuto() {
  const list = $('autoList');
  list.textContent = '';
  state.autoSites.forEach((domain, i) => {
    const li = document.createElement('li');
    li.className = 'rule';
    const name = document.createElement('span');
    name.className = 'domain';
    name.textContent = domain;
    const remove = document.createElement('button');
    remove.className = 'remove';
    remove.type = 'button';
    remove.title = t('remove');
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      state.autoSites.splice(i, 1);
      renderAuto();
      persist();
    });
    li.append(name, remove);
    list.appendChild(li);
  });
}

function addAuto() {
  const domain = normalizeDomain($('autoDomain').value).replace(/^www\./, '');
  if (!domain) { $('autoDomain').focus(); return; }
  if (!state.autoSites.includes(domain)) state.autoSites.push(domain);
  $('autoDomain').value = '';
  renderAuto();
  persist();
}

function loadIntoForm() {
  for (const key of CHECKBOXES) $(key).checked = !!state[key];
  $('dimLevel').value = state.dimLevel;
  renderFit();
  updateDimLabel();
  updateDefaultLabel();
  renderRules();
  renderAuto();
  renderHosts();
  renderPrefs();
  renderDocks();
  renderKeys();
}

/* ------------------------------------------------------------------
 * Event wiring
 * ---------------------------------------------------------------- */

async function init() {
  globalThis.FFS_localize();
  const area = await getStorageArea();
  state = structuredClone({ ...DEFAULTS, ...(await area.get(DEFAULTS)) });
  saved = structuredClone(state);
  ext.storage.onChanged.addListener(() => { refresh().catch(console.error); });

  buildKeys();

  // Simple toggles write straight to state + persist.
  for (const key of CHECKBOXES) {
    $(key).addEventListener('change', () => {
      state[key] = $(key).checked;
      if (key === 'defaultEnabled') updateDefaultLabel();
      persist();
    });
  }

  $('dimLevel').addEventListener('input', updateDimLabel);
  $('dimLevel').addEventListener('change', () => {
    state.dimLevel = Number($('dimLevel').value);
    persist();
  });

  for (const b of $('fitMode').querySelectorAll('[data-fit]')) {
    b.addEventListener('click', () => {
      state.fitMode = b.dataset.fit;
      renderFit();
      persist();
    });
  }

  for (const b of $('dockSide').querySelectorAll('[data-side]')) {
    b.addEventListener('click', () => {
      state.dockSide = b.dataset.side;
      renderDocks();
      persist();
    });
  }

  $('addRule').addEventListener('click', addRule);
  $('ruleDomain').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addRule(); }
  });

  $('addAuto').addEventListener('click', addAuto);
  $('autoDomain').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addAuto(); }
  });

  $('addHost').addEventListener('click', addHost);
  for (const id of ['hostDomain', 'hostTarget']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addHost(); }
    });
  }

  $('save').addEventListener('click', () => persist());

  $('exportSettings').addEventListener('click', exportSettings);
  $('importSettings').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // the same file can be picked again
    if (file) importSettings(file).catch(console.error);
  });

  $('reset').addEventListener('click', async () => {
    state = structuredClone(DEFAULTS);
    $('ruleDomain').value = '';
    loadIntoForm();
    await persist();
  });

  loadIntoForm();
}

function addRule() {
  const domain = normalizeDomain($('ruleDomain').value);
  if (!domain) { $('ruleDomain').focus(); return; }

  // Update an existing rule instead of duplicating it.
  const existing = state.siteRules.find((r) => r.domain === domain);
  if (existing) existing.enabled = $('ruleState').value === 'on';
  else state.siteRules.push({ domain, enabled: $('ruleState').value === 'on' });

  $('ruleDomain').value = '';
  renderRules();
  persist();
  $('ruleDomain').focus();
}

/* ------------------------------------------------------------------
 * Backup: export / import settings as JSON
 * ---------------------------------------------------------------- */

function exportSettings() {
  const data = {
    app: 'fake-fullscreen',
    version: ext.runtime.getManifest().version,
    exportedAt: new Date().toISOString(),
    settings: state,
  };
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `fake-fullscreen-settings-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importSettings(file) {
  $('importError').textContent = '';
  $('importNote').textContent = '';
  let parsed;
  try {
    if (file.size > 1024 * 1024) throw new Error('too big');
    parsed = JSON.parse(await file.text());
  } catch {
    $('importError').textContent = t('optImportBadJson');
    return;
  }
  const { settings, skipped } = globalThis.FFS_sanitizeSettings(parsed);
  const count = Object.keys(settings).length;
  if (!count) {
    $('importError').textContent = t('optImportNothing');
    return;
  }
  state = structuredClone({ ...state, ...settings });
  loadIntoForm();
  await persist();
  $('importNote').textContent = skipped.length
    ? t('optImportedSkipped', count, skipped.join(', '))
    : t('optImported', count);
}

function flashStatus() {
  const el = $('status');
  el.classList.add('show');
  clearTimeout(flashStatus.__t);
  flashStatus.__t = setTimeout(() => el.classList.remove('show'), 1600);
}

init().catch(console.error);
