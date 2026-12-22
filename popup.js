/**
 * Fake Fullscreen / Theater Mode — control panel (popup) logic
 * ================================================================
 * Dark Reader-style panel. Reads/writes the same storage as
 * content.js / options.js; content scripts pick changes up live via
 * storage.onChanged, so the popup never needs to message tabs for
 * *applying* settings — only for asking "which host is this tab?"
 * (tabs.sendMessage reaches the content script with no extra
 * permissions).
 */

'use strict';

/** Cross-browser API handle: Firefox/Zen expose `browser`, Chromium
 *  (Chrome, Brave, Edge, …) exposes `chrome` — both promise-based in MV3. */
const ext = globalThis.browser || globalThis.chrome;

const $ = (id) => document.getElementById(id);
const t = globalThis.FFS_t;

/** "+1 layer" / "-2 layers", translated. */
function layersText(levels) {
  return t(Math.abs(levels) === 1 ? 'layers1' : 'layersN', `${levels > 0 ? '+' : ''}${levels}`);
}

/** Keys this panel touches, with their defaults from defaults.js. */
const PANEL_DEFAULTS = Object.fromEntries(
  ['masterEnabled', 'preventNativeFullscreen', 'buttonEnabled', 'defaultEnabled', 'siteRules', 'autoSites', 'fitMode', 'rememberSite', 'sitePrefs']
    .map((k) => [k, structuredClone(globalThis.FFS_DEFAULTS[k])]),
);

let state = { ...PANEL_DEFAULTS };
let siteHost = ''; // hostname of the active tab, '' when unavailable

/* ------------------------------------------------------------------
 * Storage (same sync-with-local-fallback strategy as the other pages)
 * ---------------------------------------------------------------- */

async function getStorageArea() {
  try {
    await ext.storage.sync.get({ __ffs_probe: null });
    return ext.storage.sync;
  } catch {
    return ext.storage.local;
  }
}

async function setKey(key, value) {
  const area = await getStorageArea();
  await area.set({ [key]: value });
}

/* ------------------------------------------------------------------
 * Active-tab site info (ask the top-frame content script)
 * ---------------------------------------------------------------- */

async function detectActiveSite() {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) return null;
    // Only the top frame answers 'ffs:site-info' (see content.js).
    return await ext.tabs.sendMessage(tab.id, { type: 'ffs:site-info' });
  } catch {
    return null; // about:, addons.mozilla.org, PDF viewer, … no content script
  }
}

/* ------------------------------------------------------------------
 * UI
 * ---------------------------------------------------------------- */

function renderSiteCard(info) {
  const section = $('siteSection');
  const hostEl = $('siteHost');
  const toggle = $('siteEnabled');

  if (!info || !info.hostname) {
    section.classList.add('unavailable');
    hostEl.textContent = t('popSiteUnavailable');
    $('siteHint').textContent = t('popSiteNoAccess');
    toggle.checked = false;
    toggle.disabled = true;
    $('autoRow').hidden = true;
    return;
  }

  siteHost = info.hostname;
  section.classList.remove('unavailable');
  hostEl.textContent = siteHost;
  hostEl.title = siteHost;

  // Effective state = most specific matching rule (maybe a parent
  // domain's), else the global default. Same lookup as content.js.
  const rule = globalThis.FFS_bestRule(state.siteRules, siteHost);
  toggle.checked = rule ? !!rule.enabled : state.defaultEnabled;
  $('siteHint').textContent = t(rule ? 'popSiteCustom' : 'popSiteDefault');
  $('siteAuto').checked = state.autoSites.some((d) => coversHost(d, siteHost));
}

/** Does a stored domain cover this host (itself or a subdomain)? */
const coversHost = globalThis.FFS_domainMatches;

function updateMasterHint() {
  $('masterHint').textContent = t($('masterEnabled').checked ? 'popMasterOn' : 'popMasterOff');
}

/* ------------------------------------------------------------------
 * Wiring
 * ---------------------------------------------------------------- */

async function init() {
  globalThis.FFS_localize();

  // Version from the manifest — never goes stale in the markup.
  $('ver').textContent = `v${ext.runtime.getManifest().version}`;

  const area = await getStorageArea();
  state = { ...PANEL_DEFAULTS, ...(await area.get(PANEL_DEFAULTS)) };

  // Master switch
  const master = $('masterEnabled');
  master.checked = state.masterEnabled;
  updateMasterHint();
  master.addEventListener('change', () => {
    state.masterEnabled = master.checked;
    updateMasterHint();
    setKey('masterEnabled', master.checked);
  });

  // Simple behavior toggles
  for (const key of ['preventNativeFullscreen', 'buttonEnabled']) {
    const el = $(key);
    el.checked = state[key];
    el.addEventListener('change', () => {
      state[key] = el.checked;
      setKey(key, el.checked);
    });
  }

  const info = await detectActiveSite();

  // Picture fit. A live theater applies and remembers it itself (its
  // frame may be an embed of another site); without one it is saved for
  // this site, or as the default where there is no site to save it for.
  const fitBtns = $('fitMode').querySelectorAll('[data-fit]');
  const fitHost = state.rememberSite && info && info.hostname ? info.hostname : '';
  const live = await askTheaterFrame('ffs:fit-info');
  let fit = (live && live.fit) ||
    (fitHost && globalThis.FFS_sitePref(state.sitePrefs, fitHost, 'fit')) || state.fitMode;
  const renderFit = () => {
    for (const b of fitBtns) b.setAttribute('aria-pressed', String(b.dataset.fit === fit));
  };
  renderFit();
  for (const b of fitBtns) {
    b.addEventListener('click', async () => {
      fit = b.dataset.fit;
      renderFit();
      if (await askTheaterFrame('ffs:set-fit', { fit })) return;
      if (fitHost) {
        const area = await getStorageArea();
        const { sitePrefs } = await area.get({ sitePrefs: [] });
        setKey('sitePrefs', globalThis.FFS_withSitePref(sitePrefs, fitHost, 'fit', fit, state.fitMode));
      } else setKey('fitMode', fit);
    });
  }

  // Site card
  renderSiteCard(info);

  // Action buttons — need a page our content script can reach, with
  // the extension active there.
  const usable = !!(info && info.hostname && info.active);

  // "Theater mode for this tab's video": same probe as the shortcut
  // (background picks the best video across all frames, or exits).
  const toggleBtn = $('toggleTheater');
  toggleBtn.disabled = !usable;
  if (info && info.theaterActive) toggleBtn.textContent = t('exitTheater');
  toggleBtn.addEventListener('click', async () => {
    try { await ext.runtime.sendMessage({ type: 'ffs:toggle-active-tab' }); } catch { /* ignore */ }
    window.close();
  });

  const pickBtn = $('pickElement');
  pickBtn.disabled = !usable;
  pickBtn.addEventListener('click', async () => {
    try {
      const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id != null) {
        await ext.tabs.sendMessage(tab.id, { type: 'ffs:start-picker' });
      }
    } catch {
      /* page without our content script (about:, addons.mozilla.org, …) */
    }
    window.close();
  });

  // Chat beside the video.
  initDockCard(usable);

  // "Player layer" card (only while a theater is live in this tab).
  initLayerCard();

  $('siteEnabled').addEventListener('change', async (e) => {
    if (!siteHost) return;
    const desired = e.target.checked;
    const rules = state.siteRules.filter((r) => r.domain !== siteHost);
    // What this host gets without a rule of its own: a parent domain's
    // rule, else the default. A rule equal to that adds nothing — drop it
    // to keep the list clean; only store genuine exceptions.
    const inherited = globalThis.FFS_bestRule(rules, siteHost);
    if (desired !== (inherited ? !!inherited.enabled : state.defaultEnabled)) {
      rules.push({ domain: siteHost, enabled: desired });
    }
    state.siteRules = rules;
    $('siteHint').textContent = t(globalThis.FFS_bestRule(rules, siteHost) ? 'popSiteCustom' : 'popSiteDefault');
    await setKey('siteRules', rules);
  });

  // Auto theater for this site (stored without www., so it covers both).
  $('siteAuto').addEventListener('change', async (e) => {
    if (!siteHost) return;
    // Off removes every entry covering this host (e.g. google.com for
    // mail.google.com); on adds the host itself, without www.
    state.autoSites = state.autoSites.filter((d) => !coversHost(d, siteHost));
    if (e.target.checked) state.autoSites.push(siteHost.replace(/^www\./, ''));
    await setKey('autoSites', state.autoSites);
  });

  // Footer
  $('openOptions').addEventListener('click', () => {
    ext.runtime.openOptionsPage();
    window.close();
  });
}

/* ------------------------------------------------------------------
 * Chat beside the video — answered by the page's top frame.
 * ---------------------------------------------------------------- */

async function initDockCard(usable) {
  const start = $('dockStart');
  const pick = $('dockPick');
  let docked = false;
  const render = (dock) => {
    docked = !!(dock && (dock.live || dock.selector));
    start.textContent = t(docked ? 'popDockRemove' : 'popDockStart');
    $('dockDesc').title = (dock && dock.selector) || '';
  };
  start.disabled = pick.disabled = !usable;
  if (!usable) return;
  render(await askTheaterFrame('ffs:dock-info'));
  start.addEventListener('click', async () => {
    if (docked) { render(await askTheaterFrame('ffs:dock-remove')); return; }
    await askTheaterFrame('ffs:dock-start');
    window.close();
  });
  pick.addEventListener('click', async () => {
    await askTheaterFrame('ffs:dock-start', { pick: true });
    window.close();
  });
}

/* ------------------------------------------------------------------
 * Player layer card — the frame owning the live theater answers
 * ffs:host-* messages (see content.js); every other frame stays silent.
 * ---------------------------------------------------------------- */

async function askTheaterFrame(type, extra) {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) return null;
    return (await ext.tabs.sendMessage(tab.id, { type, ...extra })) || null;
  } catch {
    return null;
  }
}

function renderLayer(info) {
  const section = $('layerSection');
  if (!info) { section.hidden = true; return; }
  section.hidden = false;
  $('layerEl').textContent = info.label;
  $('layerEl').title = info.label;
  $('layerUp').disabled = !info.canUp;
  $('layerDown').disabled = !info.canDown;
  $('layerSave').title = t('popLayerSaveTip', info.hostname.replace(/^www\./, '') || t('popThisSite'));
  const r = info.rule;
  $('layerStatus').textContent = r
    ? t('popLayerRule', r.domain, r.selector || layersText(r.levels))
    : t('popLayerDetected');
  $('layerAuto').disabled = !r;
}

async function initLayerCard() {
  renderLayer(await askTheaterFrame('ffs:host-info'));
  const act = (type, extra) => async () => renderLayer(await askTheaterFrame(type, extra));
  $('layerUp').addEventListener('click', act('ffs:host-step', { dir: 1 }));
  $('layerDown').addEventListener('click', act('ffs:host-step', { dir: -1 }));
  $('layerSave').addEventListener('click', act('ffs:host-save'));
  $('layerAuto').addEventListener('click', act('ffs:host-auto'));
}

init().catch(console.error);
