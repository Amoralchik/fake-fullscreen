/**
 * Fake Fullscreen — default settings, the single source of truth.
 * ================================================================
 * Loaded before content.js (manifest content_scripts) and by the
 * popup and settings pages (<script src="defaults.js">). Exposes
 * globalThis.FFS_DEFAULTS, FFS_FIT_MODES, FFS_domainMatches,
 * FFS_bestRule and FFS_sanitizeSettings.
 *
 * Stored in ext.storage.sync (falls back to local). Per-site control
 * is a flat rules list + a default:
 *   - masterEnabled  global kill switch
 *   - defaultEnabled run on sites that have no explicit rule
 *   - siteRules      [{ domain, enabled }] — most specific domain wins
 */

'use strict';

(() => {
  const deepFreeze = (o) => {
    for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
    return Object.freeze(o);
  };

  /** Picture fit modes, in the order the Z key cycles them. */
  const FIT_MODES = ['contain', 'cover', 'fill'];

  /** A theater key: the physical key (e.code), and what it prints. */
  const key = (code, char) => ({ code, key: char });

  /** Live chats the panel's "Dock chat" finds without picking. */
  const KNOWN_CHATS = [
    { domain: 'youtube.com', selector: 'ytd-live-chat-frame#chat' },
    { domain: 'twitch.tv', selector: '.chat-shell, [data-a-target="right-column-chat-bar"]' },
    { domain: 'kick.com', selector: '#channel-chatroom' },
  ];

  const DEFAULTS = {
    masterEnabled:     true,   // global kill switch
    defaultEnabled:    true,   // sites with no rule are on/off by default
    siteRules:         [],     // [{ domain: 'example.com', enabled: true }]
    autoSites:         [],     // ['example.com']: theater opens by itself when a video starts
    // Per-site player CONTAINER rules — which element becomes the theater
    // for a given kind of content. kind: 'video' (the only auto-detected
    // kind today; the field leaves room for others). target is either
    //   selector: CSS selector, matched as video.closest(selector), or
    //   levels:   ±N steps from the auto-detected container (+ = outward)
    // Ships with YouTube's player root: its controls live in #movie_player,
    // and theatering the bare <video> leaves them unreachable.
    siteHosts: [
      { domain: 'youtube.com', kind: 'video', selector: '#movie_player' },
      { domain: 'youtube-nocookie.com', kind: 'video', selector: '#movie_player' },
    ],
    preventNativeFullscreen: true, // redirect requestFullscreen → theater mode
    canvasPlayers:     true,   // …also for <canvas> players (WebGL video, cloud gaming, games)
    buttonEnabled:     true,   // show floating buttons on videos
    buttonHoverOnly:   true,   // only show them near the cursor
    hideNativeControls: false, // strip video.controls while in theater
    clickOutsideExits: true,   // clicking the dark overlay exits
    dimLevel:          0.78,   // backdrop darkness, 0–1
    fitMode:           'contain', // how the picture fills the theater: one of FIT_MODES
    ambient:           false,  // glow of the picture's colors in the letterbox bars
    rememberSite:      true,   // fit and speed chosen in theater stick to the site
    sitePrefs:         [],     // [{ domain, fit?, speed? }], newest first
    siteDocks:         [],     // [{ domain, selector, width? }]: element kept beside the theater
    dockSide:          'right', // 'right' | 'left'
    theaterKeys:       true,   // single-key shortcuts in theater, and Ctrl+wheel zoom
    theaterKeyMap: {           // action → key, null = no key
      fit:       key('KeyZ', 'z'),
      slower:    key('BracketLeft', '['),
      faster:    key('BracketRight', ']'),
      normal:    key('Backslash', '\\'),
      pip:       key('KeyP', 'p'),
      zoomIn:    key('Equal', '='),
      zoomOut:   key('Minus', '-'),
      zoomReset: key('Digit0', '0'),
      dock:      null,
    },
  };

  /** Does a stored domain cover this host (itself or a subdomain)? */
  function domainMatches(pattern, host) {
    const p = String(pattern || '').trim().toLowerCase();
    return !!p && (host === p || host.endsWith('.' + p));
  }

  /**
   * The rule that applies to a host: the most specific (longest) matching
   * domain, whatever the order of the list. Null when none matches.
   */
  function bestRule(rules, host) {
    let best = null;
    for (const r of rules || []) {
      if (!r || !domainMatches(r.domain, host)) continue;
      if (!best || r.domain.trim().length > best.domain.trim().length) best = r;
    }
    return best;
  }

  /* --------------------------------------------------------------
   * Per-site fit and speed (sitePrefs)
   * ------------------------------------------------------------ */

  /** A remembered value for a host, from the most specific entry that has it. */
  function sitePref(prefs, host, name) {
    const r = bestRule((prefs || []).filter((p) => p && p[name] !== undefined), host);
    return r ? r[name] : undefined;
  }

  /**
   * The list with one value remembered for a host (without www.). A value
   * the host would get anyway (a parent domain's, else `fallback`) is not
   * stored. Capped: one synced item holds 8 KB.
   */
  function withSitePref(prefs, host, name, value, fallback) {
    const domain = host.replace(/^www\./, '');
    const own = { ...(prefs || []).find((p) => p && p.domain === domain) };
    delete own[name];
    const rest = (prefs || []).filter((p) => p && p.domain !== domain);
    const inherited = sitePref(rest, domain, name);
    const entry = { ...own, domain };
    if (value !== (inherited === undefined ? fallback : inherited)) entry[name] = value;
    return (Object.keys(entry).length > 1 ? [entry, ...rest] : rest).slice(0, 100);
  }

  /** The key map with defaults for actions a stored map doesn't know yet. */
  const keyMap = (stored) => ({ ...DEFAULTS.theaterKeyMap, ...stored });

  /** A key that can be a theater key: one printed character. */
  const isKey = (k) => !!k && typeof k.code === 'string' && k.code.length <= 30 &&
    typeof k.key === 'string' && [...k.key].length === 1 && k.key.trim() !== '';

  /* --------------------------------------------------------------
   * Validation for imported settings (Settings → Backup). Anything
   * unknown or malformed is dropped, never stored.
   * ------------------------------------------------------------ */

  const isDomain = (d) => typeof d === 'string' && d.length <= 253 && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(d);
  const num = (lo, hi) => (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined);
  const oneOf = (list) => (v) => (list.includes(v) ? v : undefined);
  const list = (item) => (v) => (Array.isArray(v) ? v.map(item).filter(Boolean) : undefined);

  /** Per-key validators; a key whose default is a boolean needs none. */
  const VALIDATE = {
    dimLevel: num(0.3, 0.95),
    fitMode: oneOf(FIT_MODES),
    dockSide: oneOf(['right', 'left']),
    sitePrefs: list((r) => {
      if (!r || !isDomain(r.domain)) return null;
      const out = { domain: r.domain };
      if (FIT_MODES.includes(r.fit)) out.fit = r.fit;
      const speed = num(0.1, 16)(r.speed);
      if (speed !== undefined) out.speed = speed;
      return Object.keys(out).length > 1 ? out : null;
    }),
    siteDocks: list((r) => {
      if (!r || !isDomain(r.domain) || typeof r.selector !== 'string') return null;
      const selector = r.selector.trim();
      if (!selector || selector.length > 300) return null;
      const width = num(200, 2000)(r.width);
      return { domain: r.domain, selector, ...(width === undefined ? {} : { width }) };
    }),
    theaterKeyMap: (v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out = {};
      for (const [action, preset] of Object.entries(DEFAULTS.theaterKeyMap)) {
        const k = v[action];
        out[action] = k === null ? null : isKey(k) ? { code: k.code, key: k.key.toLowerCase() } : preset;
      }
      return out;
    },
    autoSites: list((d) => (isDomain(d) ? d : null)),
    siteRules: list((r) => (r && isDomain(r.domain) && typeof r.enabled === 'boolean'
      ? { domain: r.domain, enabled: r.enabled } : null)),
    siteHosts: list((r) => {
      if (!r || !isDomain(r.domain) || r.kind !== 'video') return null;
      if (typeof r.selector === 'string' && r.selector.trim() && r.selector.length <= 300) {
        return { domain: r.domain, kind: 'video', selector: r.selector.trim() };
      }
      if (Number.isInteger(r.levels) && r.levels !== 0 && Math.abs(r.levels) <= 20) {
        return { domain: r.domain, kind: 'video', levels: r.levels };
      }
      return null;
    }),
  };

  /**
   * Clean an imported settings object (a backup file, or its `settings`
   * field). Returns { settings, skipped }: only known, valid keys; the
   * names of keys that were present but rejected.
   */
  function sanitizeSettings(input) {
    const src = input && typeof input === 'object' && input.settings && typeof input.settings === 'object'
      ? input.settings : input;
    const settings = {};
    const skipped = [];
    if (!src || typeof src !== 'object' || Array.isArray(src)) return { settings, skipped: ['(not a settings object)'] };
    for (const [key, value] of Object.entries(src)) {
      if (!(key in DEFAULTS)) { skipped.push(key); continue; }
      const check = VALIDATE[key] || (typeof DEFAULTS[key] === 'boolean'
        ? (v) => (typeof v === 'boolean' ? v : undefined) : () => undefined);
      const clean = check(value);
      if (clean === undefined) skipped.push(key);
      else settings[key] = clean;
    }
    return { settings, skipped };
  }

  // Content scripts of one extension share an isolated world: a reload of
  // the script (extension update) must not throw on redefinition.
  if (!globalThis.FFS_DEFAULTS) {
    Object.defineProperty(globalThis, 'FFS_DEFAULTS', { value: deepFreeze(DEFAULTS) });
    Object.defineProperty(globalThis, 'FFS_FIT_MODES', { value: deepFreeze(FIT_MODES) });
    Object.defineProperty(globalThis, 'FFS_domainMatches', { value: domainMatches });
    Object.defineProperty(globalThis, 'FFS_bestRule', { value: bestRule });
    Object.defineProperty(globalThis, 'FFS_KNOWN_CHATS', { value: deepFreeze(KNOWN_CHATS) });
    Object.defineProperty(globalThis, 'FFS_sitePref', { value: sitePref });
    Object.defineProperty(globalThis, 'FFS_withSitePref', { value: withSitePref });
    Object.defineProperty(globalThis, 'FFS_keyMap', { value: keyMap });
    Object.defineProperty(globalThis, 'FFS_isKey', { value: isKey });
    Object.defineProperty(globalThis, 'FFS_sanitizeSettings', { value: sanitizeSettings });
  }
})();
