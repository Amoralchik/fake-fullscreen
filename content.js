/**
 * Fake Fullscreen / Theater Mode — content script
 * ================================================================
 * Runs in EVERY frame of every tab (manifest: all_frames: true), so
 * videos inside same-origin AND cross-origin iframes are covered:
 * each frame manages its own <video> elements.
 *
 * Responsibilities
 *   1. Discover <video> elements — including inside open Shadow DOM.
 *   2. Attach a floating "Theater" button to each one.
 *   3. Enter/exit fake fullscreen (fixed + max z-index + dark overlay
 *      + scroll lock). Never touches the real Fullscreen API.
 *   4. Answer "probe" messages from background.js so the keyboard
 *      shortcut / toolbar button toggle exactly ONE video per tab,
 *      even when page + iframes all contain players.
 *
 * Everything tunable lives in defaults.js, CLS below and content.css.
 */

(() => {
  'use strict';

  /** Cross-browser API handle: Firefox/Zen expose `browser`, Chromium
   *  (Chrome, Brave, Edge, …) exposes `chrome` — both promise-based in MV3. */
  const ext = globalThis.browser || globalThis.chrome;

  // Re-injection guard (e.g. extension reload while the tab is open).
  if (window.__ffsContentLoaded) return;
  Object.defineProperty(window, '__ffsContentLoaded', { value: true });

  /* ================================================================
   * Configuration
   * ================================================================ */

  /** CSS class names (see content.css). */
  const CLS = {
    videoActive:  'ffs-video--theater',  // theater on the bare <video> itself
    hostActive:   'ffs-theater-host',    // theater on a player CONTAINER
    videoFill:    'ffs-video--fill',     // <video> inside a container host
    btn:          'ffs-btn',
    btnVisible:   'ffs-btn--visible',
    btnActive:    'ffs-btn--active',
    overlay:      'ffs-overlay',
    overlayShown: 'ffs-overlay--shown',
    locked:       'ffs-scroll-locked',
    picking:      'ffs-picking',        // on <html> while the element picker is up
    pickOutline:  'ffs-pick-outline',
    pickLabel:    'ffs-pick-label',
    pickHint:     'ffs-pick-hint',      // "click an element…" pill
    toast:        'ffs-toast',          // transient status pill
    toastShown:   'ffs-toast--shown',
  };

  const PATH_EXPAND = 'M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4';
  const PATH_COLLAPSE = 'M2 6h4V2M14 6h-4V2M2 10h4v4M14 10h-4v4';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** Build the expand/collapse SVG icon safely (no innerHTML — AMO linter). */
  function makeIcon(pathD) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', pathD);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.7');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  /** Rebuild a theater button's content: active → icon only; inactive → icon + label. */
  function renderButtonContent(button, isActive) {
    button.replaceChildren();
    button.appendChild(makeIcon(isActive ? PATH_COLLAPSE : PATH_EXPAND));
    if (!isActive) {
      const label = document.createElement('span');
      label.textContent = 'Theater';
      button.appendChild(label);
    }
  }

  /** Default settings and fit modes: defaults.js (loaded first). */
  const DEFAULTS = globalThis.FFS_DEFAULTS;
  const FIT_MODES = globalThis.FFS_FIT_MODES;
  const FIT_LABELS = { contain: 'Fit: letterbox', cover: 'Fit: fill (crop)', fill: 'Fit: stretch' };

  let settings = { ...DEFAULTS };

  /* ================================================================
   * State
   * ================================================================ */

  /** video element -> { button, lastActive } */
  const tracked = new Map();

  /** Active theater session or null. */
  let theater = null; // { video, saved:{cssText, hadStyleAttr, controls, parent, next}, reparented }

  let overlay = null;
  let scrollSave = null;
  let feedHold = null;      // keeps the post's slot + scroll while theatered (see holdFeedSlot)
  let controlsGuard = null; // MutationObserver keeping native controls stripped
  // inside: cursor is in this document; movedAt: last mousemove (ms)
  const mouse = { x: -1, y: -1, inside: false, movedAt: 0, idleTimer: 0 };

  // Element picker ("Select element…" from the popup) — top frame only.
  let picker = null; // { outline, label, hint, current, mx, my }
  // True while this frame's <iframe> is theatered BY the parent frame
  // (picker on a cross-origin embed): this frame stands down.
  let iframeTheaterAbove = false;

  /* ================================================================
   * Small helpers
   * ================================================================ */

  const noopCatch = () => {};

  function currentHostname() {
    try { return (location.hostname || '').toLowerCase(); } catch { return ''; }
  }

  /** Does the current site opt in to the extension? */
  function domainMatches(pattern, host) {
    pattern = String(pattern || '').trim().toLowerCase();
    if (!pattern) return false;
    return host === pattern || host.endsWith('.' + pattern);
  }

  /** True when the extension should be active on the current host. */
  function extensionActiveHere() {
    if (!settings.masterEnabled) return false;
    const host = currentHostname();
    if (!host) return true; // about:blank / data: etc. — leave enabled
    for (const rule of (settings.siteRules || [])) {
      if (domainMatches(rule.domain, host)) return !!rule.enabled;
    }
    return settings.defaultEnabled;
  }

  function pointNearRect(px, py, r, pad) {
    return px >= r.left - pad && px <= r.right + pad &&
           py >= r.top - pad && py <= r.bottom + pad;
  }

  /* ----------------------------------------------------------------
   * Settings storage (sync with local fallback, e.g. private mode)
   * -------------------------------------------------------------- */

  async function getStorageArea() {
    try {
      await ext.storage.sync.get({ __ffs_probe: null });
      return ext.storage.sync;
    } catch {
      return ext.storage.local;
    }
  }

  async function loadSettings() {
    try {
      const area = await getStorageArea();
      const stored = await area.get(DEFAULTS);
      settings = { ...DEFAULTS, ...stored };
    } catch {
      /* keep defaults */
    }
    if (!FIT_MODES.includes(settings.fitMode)) settings.fitMode = DEFAULTS.fitMode;
    applyDimLevel();
    applyFit();
  }

  function applyDimLevel() {
    if (overlay) overlay.style.setProperty('--ffs-dim', String(settings.dimLevel));
  }

  /**
   * Picture fit for the theatered video (content.css reads data-ffs-fit).
   * Letterbox is the CSS default, so it needs no attribute.
   */
  function applyFit() {
    const video = theater && theater.video;
    if (!video) return;
    if (settings.fitMode === 'contain') delete video.dataset.ffsFit;
    else video.dataset.ffsFit = settings.fitMode;
  }

  /**
   * Ambient backdrop (settings.ambient): every ~120 ms the current frame
   * is drawn into a 48×27 canvas in the backdrop, which CSS blurs into a
   * glow behind the letterbox bars. Drawing a cross-origin video only
   * taints the canvas (never read back, so harmless); DRM video draws
   * black, which leaves the bars plain black, as without the setting.
   */
  let ambient = null; // { canvas, timer, host, video }

  function startAmbient() {
    stopAmbient();
    const video = theater && theater.video;
    if (!settings.ambient || !video || !overlay) return;
    const canvas = document.createElement('canvas');
    canvas.width = 48;
    canvas.height = 27;
    canvas.className = 'ffs-ambient';
    let ctx = null;
    try { ctx = canvas.getContext('2d', { alpha: false }); } catch { /* no 2D canvas */ }
    if (!ctx) return;
    overlay.appendChild(canvas);
    overlay.classList.add('ffs-overlay--ambient');
    const host = theater.host;
    host.dataset.ffsAmbient = '1';
    video.dataset.ffsAmbient = '1';
    let lastTime = -1;
    const draw = () => {
      if (video.readyState < 2 || video.currentTime === lastTime) return; // nothing new
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        lastTime = video.currentTime;
        canvas.classList.add('ffs-ambient--live');
      } catch { /* not drawable (yet) */ }
    };
    draw();
    ambient = { canvas, timer: setInterval(draw, 120), host, video };
  }

  function stopAmbient() {
    if (!ambient) return;
    clearInterval(ambient.timer);
    ambient.canvas.remove();
    if (overlay) overlay.classList.remove('ffs-overlay--ambient');
    delete ambient.host.dataset.ffsAmbient;
    delete ambient.video.dataset.ffsAmbient;
    ambient = null;
  }

  /** Z in theater: letterbox → fill (crop) → stretch, saved as the default. */
  async function cycleFit() {
    const next = FIT_MODES[(FIT_MODES.indexOf(settings.fitMode) + 1) % FIT_MODES.length];
    settings.fitMode = next;
    applyFit(); // instantly, before the storage round-trip
    showToast(FIT_LABELS[next], 1400);
    try {
      const area = await getStorageArea();
      await area.set({ fitMode: next });
    } catch { /* the session still has it */ }
  }

  /* ----------------------------------------------------------------
   * Native-fullscreen interception
   *
   * The requestFullscreen patch itself lives in injected.js, declared
   * in manifest.json as a MAIN-world content script (runs in the page's
   * own JS world, immune to page CSP, same code in Firefox and
   * Chromium). It reads two plain DOM attributes on <html> (the DOM is
   * shared between worlds):
   *   data-ffs-prevent="1"  → interception is enabled (settings + site)
   *   data-ffs-theater="1"  → a theater session is live → press = EXIT
   * and dispatches a bubbling `ffs:request-theater` event that the
   * listener further down turns into theater mode.
   * -------------------------------------------------------------- */

  /** "Looks like a player": video ≥45% of the fullscreen target's area. */
  function looksLikePlayer(el, video) {
    try {
      const vr = video.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      if (vr.width < 100 || vr.height < 60) return false;
      return (vr.width * vr.height) >= 0.45 * Math.max(1, er.width * er.height);
    } catch { return true; }
  }

  /**
   * Page-level elements must never become the theater host. YouTube
   * fullscreens <html> (its fullscreen button calls
   * documentElement.requestFullscreen()), and theatering html/body —
   * or an app shell covering the whole viewport, like ytd-app — "works"
   * in a nightmare way: the dark overlay paints above the buried video
   * while every elementFromPoint sample still "hits" the host, so the
   * rescue ladder never promotes anything. Such targets fall back to
   * bestCandidate() + findPlayerHost() instead (bug #5).
   */
  function isPageLevel(el) {
    return el === document.documentElement || el === document.body;
  }

  /**
   * Turn a fullscreen-request target into { video, host } for
   * enterTheater. The target is authoritative only when it really is a
   * player (a <video>, or a container the video mostly covers); any
   * bigger element (html, body, an app shell) means "the main video",
   * placed by the usual heuristics.
   */
  function theaterFromTarget(target) {
    if (target instanceof HTMLVideoElement) return { video: target, host: target };
    if (target instanceof Element && !isPageLevel(target)) {
      const video = typeof target.querySelector === 'function' ? target.querySelector('video') : null;
      if (video && looksLikePlayer(target, video)) return { video, host: target };
      // Canvas players (WebGL video, cloud gaming, games): the target is
      // theatered as-is, without a video ("videoless" mode).
      if (!video && settings.canvasPlayers) {
        const canvas = target instanceof HTMLCanvasElement
          ? target
          : (typeof target.querySelector === 'function' ? target.querySelector('canvas') : null);
        if (canvas && looksLikePlayer(target, canvas)) return { video: null, host: target };
      }
    }
    return { video: bestCandidate(), host: null };
  }

  /** Enter the theater a fullscreen target resolved to (video or canvas). */
  function enterFromTarget(pick) {
    if (pick.video) enterTheater(pick.video, pick.host);
    else if (pick.host) enterTheater(null, pick.host, { explicit: true });
  }

  /** Reflect the current effective setting onto <html data-ffs-prevent>. */
  function syncPreventFlag() {
    try {
      const on = settings.preventNativeFullscreen && extensionActiveHere();
      document.documentElement.dataset.ffsPrevent = on ? '1' : '0';
      document.documentElement.dataset.ffsCanvas = on && settings.canvasPlayers ? '1' : '0';
    } catch { /* documentElement not ready yet — retried on next change */ }
  }

  ext.storage.onChanged.addListener((_changes, _area) => {
    loadSettings().then(() => {
      syncPreventFlag();
      if (!extensionActiveHere() && theater) exitTheater();
      if (theater && !!ambient !== !!(settings.ambient && theater.video)) startAmbient();
      schedulePositionUpdate();
    }).catch(noopCatch);
  });

  /* ================================================================
   * Video discovery (recursive through OPEN shadow roots)
   *
   * Closed shadow roots are invisible to any extension script —
   * nothing can be done about those; everything else is found here.
   * ================================================================ */

  /**
   * Rescan for videos; prune entries whose elements left the DOM.
   * @param {boolean} deep also descend into open shadow roots
   *   (deep scans are triggered by mutations; shallow by the interval)
   */
  function scan(deep) {
    // Prune disconnected videos (SPA navigations remove players).
    for (const video of [...tracked.keys()]) {
      if (!video.isConnected && !(theater && theater.video === video)) untrack(video);
    }
    // If the active video/host was ripped out mid-theater → exit gracefully.
    if (theater && (!theater.host.isConnected || (theater.video && !theater.video.isConnected))) {
      exitTheater();
    }

    const found = deep
      ? videosDeep(document)
      : document.querySelectorAll('video'); // cheap shallow sweep

    for (const el of found) {
      if (el instanceof HTMLVideoElement && !tracked.has(el)) track(el);
    }
    schedulePositionUpdate();
  }

  /** All <video> elements reachable through OPEN shadow roots. */
  function videosDeep(root) {
    const out = [];
    const queue = [root];
    const seen = new Set();
    while (queue.length) {
      const node = queue.pop();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      let videos;
      try { videos = node.querySelectorAll('video'); } catch { continue; }
      out.push(...videos);
      // Only shadow hosts need queueing — that's where hidden trees live.
      const all = node.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) queue.push(el.shadowRoot);
      }
    }
    return out;
  }

  /* ================================================================
   * Per-video floating button
   *
   * Rules (v1.5 rework — the old button was "always somewhere"):
   *   - shown only while the cursor is actually ON the video's player
   *     (a hit test, not just "inside its rectangle": a menu, modal or
   *     another element painted over the video hides it);
   *   - hidden as soon as the cursor leaves the page / window / tab, and
   *     after IDLE_HIDE_MS without movement (like a player's controls);
   *   - never on decorative videos (muted + looping + no controls:
   *     GIF-style clips, background loops) or tiny ones;
   *   - icon-only; the "Theater" label slides out only on hover.
   * In theater the same button is the subtle exit icon and follows the
   * same idle rule.
   * ================================================================ */

  const IDLE_HIDE_MS = 2200;  // fade buttons after this much cursor rest
  const BTN_MARGIN_PX = 12;   // offset from the video's corner
  const MIN_W = 200;          // smaller videos never get a button
  const MIN_H = 112;

  function track(video) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = CLS.btn;
    renderButtonContent(button, false);
    button.title = 'Fake Fullscreen — theater mode';
    button.setAttribute('aria-label', 'Toggle theater mode for this video');

    const ui = { button, lastActive: false, hovered: false, region: null };

    // Auto theater (settings.autoSites) when real playback starts.
    video.addEventListener('playing', () => maybeAutoEnter(video));

    // Toggle on click…
    button.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleTheater(video);
    });
    // …and make sure the site never sees interactions with our widget
    // (avoids closing menus / pausing / focus hijinks underneath).
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'touchstart', 'dblclick']) {
      button.addEventListener(type, (e) => e.stopPropagation());
    }
    button.addEventListener('mouseenter', () => { ui.hovered = true; });
    button.addEventListener('mouseleave', () => { ui.hovered = false; schedulePositionUpdate(); });

    // documentElement (not body): immune to body display/overflow games.
    (document.documentElement || document.body).appendChild(button);
    tracked.set(video, ui);
  }

  function untrack(video) {
    const ui = tracked.get(video);
    if (ui) {
      ui.button.remove();
      tracked.delete(video);
    }
  }

  /** Position/visibility pass for every button (rAF-coalesced). */
  let posScheduled = false;
  function schedulePositionUpdate() {
    if (posScheduled) return;
    posScheduled = true;
    requestAnimationFrame(() => {
      posScheduled = false;
      updatePositions();
    });
  }

  /**
   * Auto theater: on a site listed in settings.autoSites, the theater
   * opens by itself when a watchable video starts playing. Top frame
   * only (an embed can't know which site it sits on), once per video
   * source: after you exit, the same video doesn't pull you back in,
   * but the next one (YouTube reuses its <video> with a new src) does.
   */
  const autoEntered = new WeakMap(); // video → the src it auto-entered for

  function autoTheaterHere() {
    const host = currentHostname();
    return !!host && (settings.autoSites || []).some((d) => domainMatches(d, host));
  }

  function maybeAutoEnter(video) {
    if (window.top !== window || theater || picker || iframeTheaterAbove) return;
    if (!extensionActiveHere() || !autoTheaterHere()) return;
    if (isDecorative(video) || !video.isConnected) return;
    const r = video.getBoundingClientRect();
    if (r.width < MIN_W || r.height < MIN_H) return;
    const src = video.currentSrc || video.src || '';
    if (autoEntered.get(video) === src) return;
    autoEntered.set(video, src);
    enterTheater(video);
  }

  /** GIF-style / background clips: no button, they're not "watched". */
  function isDecorative(video) {
    return video.muted && video.loop && !video.controls;
  }

  /** Cursor moved recently and is still in this document. */
  function pointerActive() {
    return mouse.inside && Date.now() - mouse.movedAt < IDLE_HIDE_MS;
  }

  /**
   * Is the cursor really over this video's player? The element under
   * the cursor must be the video, something inside its player box
   * (custom players paint transparent layers over the <video>), or a
   * shadow host wrapping it.
   */
  function pointerOverVideo(video, ui, rect) {
    if (!pointNearRect(mouse.x, mouse.y, rect, 0)) return false;
    let hit = null;
    try { hit = document.elementFromPoint(mouse.x, mouse.y); } catch { return false; }
    if (!hit) return false;
    if (hit === video || hit === ui.button) return true;
    if (!ui.region || !ui.region.isConnected || !ui.region.contains(video)) {
      ui.region = findPlayerHost(video);
    }
    if (ui.region !== video && ui.region.contains(hit)) return true;
    return hit.contains(video) && looksLikePlayer(hit, video);
  }

  function updatePositions() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const activeHere = extensionActiveHere();

    for (const [video, ui] of tracked) {
      const { button } = ui;
      const isActive = !!(theater && theater.video === video);
      const rect = video.getBoundingClientRect();

      let show = false;
      if (!picker && settings.buttonEnabled && (activeHere || isActive)) {
        if (isActive) {
          // Exit icon: visible while you're moving the mouse, like the
          // player's own controls; Esc / double-click / F always work.
          show = ui.hovered || pointerActive();
        } else if (
          video.isConnected &&
          rect.width >= MIN_W && rect.height >= MIN_H &&
          rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw &&
          !isDecorative(video)
        ) {
          show = settings.buttonHoverOnly
            ? ui.hovered || (pointerActive() && pointerOverVideo(video, ui, rect))
            : true;
        }
      }
      // A parent frame theatering this frame's <iframe> owns all the UX.
      if (iframeTheaterAbove && !isActive) show = false;

      button.classList.toggle(CLS.btnVisible, show);
      button.classList.toggle(CLS.btnActive, isActive);
      if (!show) continue; // hidden: don't pay for layout reads

      // Only touch the DOM when the state actually changed.
      if (ui.lastActive !== isActive) {
        ui.lastActive = isActive;
        renderButtonContent(button, isActive);
        button.title = isActive ? 'Exit fake fullscreen (Esc)' : 'Fake Fullscreen — theater mode';
        button.setAttribute('aria-label', isActive ? 'Exit theater mode' : 'Toggle theater mode for this video');
      }

      // Anchor at the video's top-right corner, clamped into the viewport.
      // Measure the COLLAPSED size: a hovered pill is wider, and anchoring
      // on that would make it jump left under the cursor.
      const bw = ui.hovered && ui.restWidth ? ui.restWidth : (button.offsetWidth || 32);
      if (!ui.hovered) ui.restWidth = bw;
      const bh = button.offsetHeight || 30;
      const x = Math.min(
        Math.max(rect.right - bw - BTN_MARGIN_PX, BTN_MARGIN_PX),
        Math.max(BTN_MARGIN_PX, vw - bw - BTN_MARGIN_PX)
      );
      const y = Math.min(
        Math.max(rect.top + BTN_MARGIN_PX, BTN_MARGIN_PX),
        Math.max(BTN_MARGIN_PX, vh - bh - BTN_MARGIN_PX)
      );
      button.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    }
  }

  /* ----------------------------------------------------------------
   * Right-click → "Fake fullscreen this video" (context menu)
   * -------------------------------------------------------------- */

  let contextTarget = null;
  window.addEventListener('contextmenu', (e) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    contextTarget = { node: path[0] || e.target, x: e.clientX, y: e.clientY };
  }, { capture: true, passive: true });

  /** The video the context menu was opened on (or whose player it was). */
  function videoFromContextTarget() {
    if (!contextTarget) return null;
    const { node, x, y } = contextTarget;
    if (node instanceof HTMLVideoElement) return node;
    // Custom players paint layers over the video: take the tracked video
    // whose box contains the click point, preferring the playing one.
    let best = null;
    let bestScore = 0;
    for (const video of tracked.keys()) {
      if (!video.isConnected) continue;
      const r = video.getBoundingClientRect();
      if (!pointNearRect(x, y, r, 0)) continue;
      const score = r.width * r.height * (video.paused ? 1 : 3);
      if (score > bestScore) { bestScore = score; best = video; }
    }
    return best;
  }

  /* ================================================================
   * Theater mode — enter / exit
   * ================================================================ */

  function toggleTheater(video) {
    if (theater && theater.video === video) exitTheater();
    else enterTheater(video);
  }

  /**
   * Does el carry the site's own player chrome (control bar, title
   * gradient, …) as direct children outside the video's subtree?
   * That element IS the player root — the right thing to theater.
   */
  function hasPlayerChrome(el, video) {
    for (const child of el.children) {
      if (child === video || child.contains(video)) continue;
      const r = child.getBoundingClientRect();
      if (r.width >= 24 && r.height >= 8) return true;
    }
    return false;
  }

  /**
   * Climb from the <video> through same-size wrappers to the outermost
   * "player" container. Custom players (YouTube, Vimeo, …) keep their
   * control bars INSIDE that container — theatering the container keeps
   * the site's own UI visible and clickable in theater mode (bug #2).
   * We stop climbing as soon as an ancestor is meaningfully bigger:
   * that's page layout, not the player — or as soon as an ancestor
   * carries the site's own player chrome (that's the player root).
   *
   * Empty boxes are climbed THROUGH, not stopped at: players that
   * absolutely position their <video> leave the direct wrapper with a
   * zero box (YouTube's .html5-video-container is position:relative
   * with height 0 because the video inside is out of flow). Stopping
   * there used to strand the control bar on the dimmed page (bug #4).
   */
  function findPlayerHost(video) {
    let host = video;
    let el = video.parentElement;
    let realSteps = 0;
    let emptySteps = 0;
    while (
      el && realSteps < 8 && emptySteps < 8 &&
      el !== document.body && el !== document.documentElement
    ) {
      const er = el.getBoundingClientRect();
      // display:contents / hidden / empty shells have no box to theater.
      if (er.width === 0 || er.height === 0) {
        emptySteps++;
        el = el.parentElement;
        continue;
      }
      realSteps++;
      const hr = host.getBoundingClientRect();
      if (er.width > Math.max(hr.width * 1.3, hr.width + 80)) break;
      if (er.height > Math.max(hr.height * 1.45, hr.height + 140)) break;
      host = el;
      if (hasPlayerChrome(el, video)) break;
      el = el.parentElement;
    }
    return host;
  }

  /**
   * Companion to findPlayerHost: percentage sizing on the <video>
   * resolves against its containing block, which is often one of those
   * zero-sized shells. Inside a theatered container the video would
   * collapse to height 0 (YouTube again — its inline width/height are
   * overridden by .ffs-video--fill, and 100% of a 0-height shell is 0).
   * Give every empty wrapper between video and host a 100% box;
   * exitTheater undoes this exactly. Callers pass an array to collect
   * the touched elements for restoration.
   */
  function stretchEmptyWrappers(video, host, out) {
    let node = video.parentElement;
    let guard = 0;
    while (node && node !== host && guard++ < 8) {
      const r = node.getBoundingClientRect();
      const needW = r.width === 0;
      const needH = r.height === 0;
      if (needW || needH) {
        out.push({
          el: node,
          hadStyleAttr: node.hasAttribute('style'),
          cssText: node.style.cssText,
        });
        if (needW) node.style.setProperty('width', '100%', 'important');
        if (needH) node.style.setProperty('height', '100%', 'important');
      }
      node = node.parentElement;
    }
  }

  /**
   * @param {HTMLVideoElement|null} video  the video to theater; null when
   *   the picker elevates an element with no reachable video (an iframe
   *   embed, a closed shadow root) — then `host` is REQUIRED
   * @param {Element} [host]  element to elevate — the fullscreen request
   *   target when redirected, the picked element from the picker, else
   *   the climb-up heuristic
   * @param {{explicit?: boolean}} [opts]  explicit: the caller chose the
   *   host on purpose (picker, layer up/down, ladder downgrade) — skip the
   *   per-site container rules and keep that host
   */
  function enterTheater(video, host, opts = {}) {
    if (theater) exitTheater(); // switching videos restores the old one first
    if (video && !video.isConnected) return;
    if (iframeTheaterAbove) return; // a parent frame owns this frame's theater

    if (!(host instanceof Element)) {
      if (!video) return; // videoless theater needs an explicit element
      host = findPlayerHost(video);
    } else if (
      video &&
      host.ownerDocument === video.ownerDocument && // cross-doc (iframe) picks keep their host
      !containsDeep(host, video)
    ) {
      host = findPlayerHost(video);
    }

    // Per-site container rule (e.g. YouTube → #movie_player). A host the
    // user chose — by rule or explicitly — is "pinned": the rescue ladder
    // may lift it into the top layer but never swaps it for something else.
    let pinned = !!opts.explicit;
    let rule = null;
    if (video && !opts.explicit) {
      rule = hostRuleFor('video');
      const ruled = rule ? hostFromRule(rule, video, host) : null;
      if (ruled) { host = ruled; pinned = true; }
      else rule = null;
    }

    const saved = {
      cssText:      host.style.cssText,        // snapshot of inline styles
      hadStyleAttr: host.hasAttribute('style'),
      tabindex:     host.getAttribute('tabindex'),
      popoverAttr:  host.getAttribute('popover'),
      parent:       host.parentNode,
      nextSibling:  host.nextSibling,
      controls:     video ? video.controls : null,
    };

    theater = {
      video,
      host,
      saved,
      videoless: !video,
      theatersIframe: !video && host instanceof HTMLIFrameElement,
      reparented: false,
      usedPopover: false,
      buttonPopover: false,
      stretched: [],
      pinned,
      rule, // the site rule that chose this host, if any
    };

    // Keep the post's place in a feed before the player leaves the flow.
    holdFeedSlot(host);

    // A bare video theaters itself; a container keeps its own controls.
    if (host === video) video.classList.add(CLS.videoActive);
    else {
      host.classList.add(CLS.hostActive);
      if (video) {
        video.classList.add(CLS.videoFill);
        // The video must fill the elevated host — stretch any zero-sized
        // shell it is wrapped in (percentage sizing resolves against it).
        stretchEmptyWrappers(video, host, theater.stretched);
      }
    }
    applyFit();

    // Tell the page-world patch a theater session is live in this frame —
    // a second fullscreen press must find us and EXIT (bug #1).
    try { document.documentElement.dataset.ffsTheater = '1'; } catch { /* ignore */ }

    if (settings.hideNativeControls && video) {
      try { video.controls = false; } catch { /* some players guard it */ }
      // Many players re-add the `controls` attribute on play / hover /
      // loadedmetadata — keep it stripped for the whole session.
      controlsGuard = new MutationObserver(() => {
        if (video.controls) { try { video.controls = false; } catch { /* ignore */ } }
      });
      controlsGuard.observe(video, { attributes: true, attributeFilter: ['controls'] });
    }

    // Let the user drive the player with the keyboard (space / arrows / etc.)
    // while it's the focus of the theater view.
    try {
      host.setAttribute('tabindex', '-1');
      host.focus({ preventScroll: true });
    } catch { /* some players disallow programmatic focus */ }

    if (overlay) overlay.classList.add(CLS.overlayShown);
    startAmbient();
    lockScroll();
    pokeResize();
    requestAnimationFrame(pokeResize);

    // Ancestor stacking contexts (transform/filter/…) can bury a fixed
    // element — verify next frame and reparent if needed.
    requestAnimationFrame(() => ensurePaintedOnTop(0));

    notifyActive(true);
    updatePositions();
  }

  function exitTheater() {
    if (!theater) return;
    const { video, host, saved, reparented, usedPopover, buttonPopover, stretched, theatersIframe } = theater;
    theater = null;

    // Undo the top-layer popover first (if the rescue ladder used it).
    if (usedPopover) {
      try { if (host.matches(':popover-open')) host.hidePopover(); } catch { /* ignore */ }
      try {
        if (saved.popoverAttr === null) host.removeAttribute('popover');
        else host.setAttribute('popover', saved.popoverAttr);
      } catch { /* ignore */ }
    }
    if (buttonPopover) {
      const ui = tracked.get(video);
      if (ui) {
        try { if (ui.button.matches(':popover-open')) ui.button.hidePopover(); } catch { /* ignore */ }
        ui.button.removeAttribute('popover');
      }
    }

    stopAmbient();
    host.classList.remove(CLS.hostActive);
    if (video) {
      video.classList.remove(CLS.videoActive, CLS.videoFill);
      delete video.dataset.ffsFit;
    }

    try { delete document.documentElement.dataset.ffsTheater; } catch { /* ignore */ }

    if (controlsGuard) { controlsGuard.disconnect(); controlsGuard = null; }
    if (video) { try { video.controls = saved.controls; } catch { /* ignore */ } }

    // Restore the tabindex we may have set for keyboard control.
    try {
      if (saved.tabindex === null) host.removeAttribute('tabindex');
      else host.setAttribute('tabindex', saved.tabindex);
    } catch { /* ignore */ }

    // Restore exactly what was there before (inline styles only — we
    // never touch stylesheets, so author CSS is untouched).
    try {
      if (saved.hadStyleAttr) host.style.cssText = saved.cssText;
      else { host.style.cssText = ''; host.removeAttribute('style'); }
    } catch { /* ignore */ }

    // Undo the empty-wrapper stretch (see stretchEmptyWrappers).
    for (const st of stretched || []) {
      try {
        if (st.hadStyleAttr) st.el.style.cssText = st.cssText;
        else { st.el.style.cssText = ''; st.el.removeAttribute('style'); }
      } catch { /* ignore */ }
    }

    if (reparented) {
      if (saved.parent && saved.parent.isConnected) {
        try { saved.parent.insertBefore(host, saved.nextSibling); } catch { /* detached */ }
      } else if (!host.isConnected) {
        host.remove(); // orphaned by an SPA navigation — drop it quietly
      }
    }

    if (overlay) overlay.classList.remove(CLS.overlayShown);
    unlockScroll();
    // After the player is back in its slot: unfreeze the slot and
    // scroll the post back to where it was on screen.
    releaseFeedSlot();
    // Frames under a picked <iframe> may play for themselves again.
    if (theatersIframe) setIframeSuppression(false);
    pokeResize();
    requestAnimationFrame(pokeResize);
    notifyActive(false);
    schedulePositionUpdate();
  }

  /**
   * Self-healing rescue ladder. Ancestor stacking contexts / fixed
   * containing blocks (transform, filter, …) can bury or displace the
   * theater host. Each animation frame we verify and escalate:
   *
   *   0  settle, recheck
   *   1  popover "top layer" — escapes ALL stacking contexts WITHOUT
   *      moving the element, so site CSS/JS keep working (least damage)
   *   2  reparent the host to <html> (escapes ancestor traps by moving)
   *   3  host-container mode still not rendering → downgrade to
   *      bare-video theater (the classic mode)
   *   4  even that failed → restore the page instead of trapping it dark
   */
  function ensurePaintedOnTop(attempt) {
    if (!theater) return;
    const { host, video } = theater;
    if (!host.isConnected || (video && !video.isConnected)) return;

    if (looksGood(host, video)) return;

    if (attempt === 0) {
      requestAnimationFrame(() => ensurePaintedOnTop(1));
      return;
    }

    if (attempt === 1 && !theater.usedPopover && typeof host.showPopover === 'function') {
      try {
        if (!host.hasAttribute('popover')) host.popover = 'manual';
        host.showPopover();
        theater.usedPopover = true;
        // The exit button must beat the host's top layer too.
        const ui = tracked.get(video);
        if (ui && !ui.button.hasAttribute('popover')) {
          ui.button.popover = 'manual';
          ui.button.showPopover();
          theater.buttonPopover = true;
        }
      } catch { /* fall through to the reparent stage */ }
      requestAnimationFrame(() => ensurePaintedOnTop(2));
      return;
    }

    if (attempt <= 2 && !theater.reparented) {
      try {
        document.documentElement.appendChild(host);
        theater.reparented = true;
        // Equal z-index → later DOM order paints on top, so re-append our
        // widgets to stay above the host.
        if (overlay) document.documentElement.appendChild(overlay);
        for (const [, ui] of tracked) document.documentElement.appendChild(ui.button);
      } catch { /* fall through */ }
      requestAnimationFrame(() => ensurePaintedOnTop(3));
      return;
    }

    // A pinned host (site rule / layer step) is what the user asked for:
    // never downgrade it to the bare <video> — on YouTube that is exactly
    // the mode where the player's controls stop working. Leave it lifted
    // as far as the ladder got; layer up/down in the panel can adjust it.
    if (theater.pinned) return;

    if (video && host !== video) {
      const v = video;
      exitTheater();
      enterTheater(v, v, { explicit: true }); // bare-video mode; its own ladder starts fresh
      if (theater) theater.pinned = false; // a downgrade, not a user choice
      return;
    }

    exitTheater(); // last resort: leave the page as we found it
  }

  /** Host actually visible AND (in container mode) the video not collapsed. */
  function looksGood(host, video) {
    if (!paintsAbovePage(host)) return false;
    if (video && host !== video) {
      const vr = video.getBoundingClientRect();
      if (vr.width < 40 || vr.height < 40) return false; // black host, dead video
    }
    return true;
  }

  function paintsAbovePage(host) {
    const r = host.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    // 5×5 grid across the whole host, and EVERY sample must land inside
    // it. A fixed z-max element has nothing legitimate painting above it
    // — partial occlusion (site masthead, sidebar column, cookie bars…)
    // is exactly the burial this ladder exists to escape. Tolerating a
    // few misses used to leave e.g. YouTube's header visible on top of
    // the theater while the check still reported "good".
    const fractions = [0.1, 0.3, 0.5, 0.7, 0.9];
    for (const fx of fractions) {
      for (const fy of fractions) {
        const el = document.elementFromPoint(
          r.left + r.width * fx,
          r.top + r.height * fy
        );
        if (!(el && (el === host || host.contains(el)))) return false;
      }
    }
    return true;
  }

  /* ================================================================
   * Per-site player containers — rules, layer up/down, "save for site"
   *
   * Auto-detection picks the element to theater; for some sites it lands
   * one layer too low or too high (YouTube: the bare <video> instead of
   * #movie_player, whose layers carry the controls). The control panel
   * lets you step the live theater one layer up/down and save the result
   * for the site — as a CSS selector when the element has a stable one,
   * else as a ±N offset from the auto-detected container.
   * ================================================================ */

  /** Parent across open shadow-root boundaries. */
  function parentDeep(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode && el.getRootNode();
    return root && root.host ? root.host : null;
  }

  function containsDeep(ancestor, node) {
    for (let n = node; n; n = parentDeep(n)) if (n === ancestor) return true;
    return false;
  }

  /** First rule for this site + content kind ('video'). */
  function hostRuleFor(kind) {
    const host = currentHostname();
    if (!host) return null;
    for (const r of settings.siteHosts || []) {
      if (r && r.kind === kind && domainMatches(r.domain, host)) return r;
    }
    return null;
  }

  /** Apply a rule; null when it doesn't fit this page (fall back to auto). */
  function hostFromRule(rule, video, autoHost) {
    if (rule.selector) {
      let el = null;
      try {
        for (let n = video; n && !el; n = parentDeep(n)) {
          if (n.matches && n.matches(rule.selector)) el = n;
        }
      } catch { return null; } // invalid selector
      return el && !isPageLevel(el) ? el : null;
    }
    const levels = Number(rule.levels);
    if (Number.isInteger(levels) && levels !== 0) return shiftLayer(autoHost, video, levels);
    return null;
  }

  /**
   * Move n layers from `host`: n > 0 outward (parents), n < 0 inward
   * (towards the video). Never past the page level, never below the video.
   */
  function shiftLayer(host, video, n) {
    let el = host;
    if (n > 0) {
      for (let i = 0; i < n; i++) {
        const up = parentDeep(el);
        if (!up || isPageLevel(up)) break;
        el = up;
      }
    } else {
      for (let i = 0; i < -n && el !== video; i++) {
        // the child of `el` on the path down to the video
        let child = video;
        while (child && parentDeep(child) !== el) child = parentDeep(child);
        if (!child) break;
        el = child;
      }
    }
    return el;
  }

  /** "div#movie_player.html5-video-player" — for labels. */
  function describeEl(el) {
    let text = el.tagName.toLowerCase();
    if (el.id) text += `#${el.id}`;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('ffs-')).slice(0, 2).join('.')
      : '';
    if (cls) text += `.${cls}`;
    return text;
  }

  /**
   * A selector that finds `host` again from the video on future pages:
   * a plain #id, else tag + up to two classes. Must resolve back to this
   * very element via closest(), or null (then a ±N offset is saved).
   */
  function selectorFor(host, video) {
    const esc = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : v);
    const candidates = [];
    // ids with long digit runs are usually generated per page — skip those
    if (host.id && !/\d{3,}/.test(host.id)) candidates.push(`#${esc(host.id)}`);
    const classes = typeof host.className === 'string'
      ? host.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('ffs-') && !/\d{3,}/.test(c))
      : [];
    const tag = host.tagName.toLowerCase();
    if (classes.length) candidates.push(`${tag}.${classes.slice(0, 2).map(esc).join('.')}`);
    if (classes.length) candidates.push(`${tag}.${esc(classes[0])}`);
    for (const sel of candidates) {
      try {
        if (hostFromRule({ selector: sel }, video, host) === host) return sel;
      } catch { /* try the next */ }
    }
    return null;
  }

  /** Signed layer distance from the auto-detected container to `host`. */
  function layerOffset(host, video) {
    const auto = findPlayerHost(video);
    if (auto === host) return 0;
    let n = 0;
    for (let el = auto; el; el = parentDeep(el)) { if (el === host) return n; n++; }
    n = 0;
    for (let el = host; el; el = parentDeep(el)) { if (el === auto) return -n; n++; }
    return 0;
  }

  /** Live theater → panel description. */
  function theaterInfo() {
    if (!theater) return null;
    const { host, video, rule } = theater;
    return {
      hostname: currentHostname(),
      label: describeEl(host),
      canUp: !!video && !isPageLevel(parentDeep(host) || document.documentElement),
      canDown: !!video && host !== video,
      kind: video ? 'video' : null,
      rule: rule ? { domain: rule.domain, selector: rule.selector || null, levels: rule.levels || null } : null,
    };
  }

  /** Panel's ▲/▼: re-theater one layer up/down, keeping it pinned. */
  function stepLayer(dir) {
    if (!theater || !theater.video) return;
    const { video, host } = theater;
    const next = shiftLayer(host, video, dir > 0 ? 1 : -1);
    if (next === host) return;
    exitTheater();
    enterTheater(video, next, { explicit: true });
  }

  /** Panel's "Save for site": persist the live host as this site's rule. */
  async function saveLayerRule() {
    if (!theater || !theater.video) return null;
    const { video, host } = theater;
    const domain = currentHostname().replace(/^www\./, '');
    if (!domain) return null;
    const selector = selectorFor(host, video);
    const levels = selector ? 0 : layerOffset(host, video);
    const rule = selector
      ? { domain, kind: 'video', selector }
      : { domain, kind: 'video', levels };
    const area = await getStorageArea();
    const { siteHosts } = await area.get({ siteHosts: DEFAULTS.siteHosts });
    const rest = (siteHosts || []).filter((r) => !(r && r.kind === 'video' && r.domain === domain));
    // Most specific first: a saved site rule must beat broader ones.
    await area.set({ siteHosts: [rule, ...rest] });
    settings.siteHosts = [rule, ...rest];
    theater.rule = rule;
    return rule;
  }

  /** Panel's "Use automatic": drop this site's rule, re-detect. */
  async function clearLayerRule() {
    const host = currentHostname();
    const area = await getStorageArea();
    const { siteHosts } = await area.get({ siteHosts: DEFAULTS.siteHosts });
    const rest = (siteHosts || []).filter((r) => !(r && r.kind === 'video' && domainMatches(r.domain, host)));
    await area.set({ siteHosts: rest });
    settings.siteHosts = rest;
    if (theater && theater.video) {
      const v = theater.video;
      exitTheater();
      enterTheater(v);
    }
  }

  /* ================================================================
   * Element picker — "Select element…" from the control panel
   *
   * The heuristics (hover button, shortcut probe, fullscreen redirect)
   * pick the player FOR you; the picker lets YOU pick: hover the page,
   * click any element and it goes to theater mode. The click target is
   * authoritative — a container with a video inside theaters as a
   * container (site controls stay), a bare video theaters itself, and
   * an element with no reachable video (cross-origin <iframe> embed,
   * closed shadow root) is elevated as-is.
   * ================================================================ */

  /** Largest connected <video> at or inside root (open shadow roots too). */
  function firstVideoDeep(root) {
    try {
      let best = null;
      let bestArea = 0;
      for (const v of videosDeep(root)) {
        if (!v.isConnected) continue;
        const r = v.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) { bestArea = area; best = v; }
      }
      return best;
    } catch { return null; }
  }

  /**
   * Turn a picked element into { video, host } for enterTheater.
   * video may be null (elevate the element as-is); host null means "let
   * the climb-up heuristic choose". Returns null when the pick is
   * unusable (the page itself).
   */
  function resolvePick(el) {
    if (!(el instanceof Element) || isPageLevel(el)) return null;
    if (el instanceof HTMLVideoElement) return { video: el, host: el };

    // The picked container is authoritative when it holds a video.
    const inside = firstVideoDeep(el);
    if (inside) return { video: inside, host: el };

    if (el instanceof HTMLIFrameElement) {
      // Same-origin embed: use its video inside the elevated frame.
      // Cross-origin ones can't be searched — theater the frame itself.
      try {
        const doc = el.contentDocument;
        const frameVideo = doc ? firstVideoDeep(doc) : null;
        if (frameVideo) return { video: frameVideo, host: el };
      } catch { /* cross-origin */ }
      return { video: null, host: el };
    }

    // Transparent overlay painted over the video: climb to the nearest
    // ancestor that holds one, then let the usual heuristic place it.
    let node = el.parentElement;
    for (let hops = 0; node && !isPageLevel(node) && hops < 6; hops++) {
      const v = firstVideoDeep(node);
      if (v) return { video: v, host: null };
      node = node.parentElement;
    }

    // Explicit pick, no reachable video (closed shadow root player, …):
    // honor it rather than refuse.
    return { video: null, host: el };
  }

  function setIframeSuppression(on) {
    try {
      ext.runtime.sendMessage({ type: 'ffs:iframe-theater', active: !!on }).catch(noopCatch);
    } catch { /* noop */ }
  }

  /** Never let the picker select the extension's own widgets. */
  function isOwnUi(el) {
    return !!(el && el.closest && el.closest(
      '.ffs-btn, .ffs-overlay, .ffs-pick-outline, .ffs-pick-label, .ffs-pick-hint, .ffs-toast'
    ));
  }

  function startPicker() {
    if (window.top !== window) return; // the mouse only reaches the top document
    if (!extensionActiveHere()) return;
    if (theater) exitTheater(); // start from a clean slate
    if (picker) stopPicker();

    const outline = document.createElement('div');
    outline.className = CLS.pickOutline;
    const label = document.createElement('div');
    label.className = CLS.pickLabel;
    const hint = document.createElement('div');
    hint.className = CLS.pickHint;
    hint.textContent = 'Click an element to fake-fullscreen it · Esc or right-click cancels';
    const root = document.documentElement || document.body;
    root.appendChild(outline);
    root.appendChild(label);
    root.appendChild(hint);

    picker = { outline, label, hint, current: null, mx: -1, my: -1 };
    root.classList.add(CLS.picking);

    window.addEventListener('mousemove', onPickerMove, { capture: true, passive: true });
    window.addEventListener('scroll', onPickerReposition, { capture: true, passive: true });
    window.addEventListener('resize', onPickerReposition, { capture: true });
    window.addEventListener('keydown', onPickerKey, { capture: true });
    window.addEventListener('contextmenu', onPickerCancel, { capture: true });
    window.addEventListener('click', onPickerClick, { capture: true });
    window.addEventListener('touchend', onPickerTouchEnd, { capture: true });
    // The site must not react to picker interactions (drags, pauses, menus).
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart']) {
      window.addEventListener(type, swallowEvent, { capture: true });
    }
    schedulePositionUpdate(); // hide the floating Theater buttons meanwhile
  }

  function stopPicker() {
    if (!picker) return;
    picker.outline.remove();
    picker.label.remove();
    picker.hint.remove();
    document.documentElement.classList.remove(CLS.picking);

    window.removeEventListener('mousemove', onPickerMove, { capture: true });
    window.removeEventListener('scroll', onPickerReposition, { capture: true });
    window.removeEventListener('resize', onPickerReposition, { capture: true });
    window.removeEventListener('keydown', onPickerKey, { capture: true });
    window.removeEventListener('contextmenu', onPickerCancel, { capture: true });
    window.removeEventListener('click', onPickerClick, { capture: true });
    window.removeEventListener('touchend', onPickerTouchEnd, { capture: true });
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart']) {
      window.removeEventListener(type, swallowEvent, { capture: true });
    }
    picker = null;
    schedulePositionUpdate();
  }

  function swallowEvent(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onPickerMove(e) {
    if (!picker) return;
    picker.mx = e.clientX;
    picker.my = e.clientY;
    let el = null;
    try { el = document.elementFromPoint(e.clientX, e.clientY); } catch { /* ignore */ }
    if (isOwnUi(el)) el = null;
    if (picker.current === el) return;
    picker.current = el;
    drawPicker();
  }

  function onPickerReposition() {
    if (!picker || !picker.current) return;
    requestAnimationFrame(drawPicker); // wait for layout, then re-measure
  }

  function onPickerKey(e) {
    if (!picker || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stopPicker();
  }

  function onPickerCancel(e) {
    if (!picker) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    stopPicker();
  }

  function onPickerClick(e) {
    if (!picker) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    let el = null;
    try { el = document.elementFromPoint(e.clientX, e.clientY); } catch { /* ignore */ }
    if (isOwnUi(el)) return; // clicked our own widget — keep picking
    attemptPick(el);
  }

  function onPickerTouchEnd(e) {
    if (!picker) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const t = e.changedTouches && e.changedTouches[0];
    if (!t) return;
    let el = null;
    try { el = document.elementFromPoint(t.clientX, t.clientY); } catch { /* ignore */ }
    if (isOwnUi(el)) return;
    attemptPick(el);
  }

  function attemptPick(el) {
    const pick = resolvePick(el);
    if (!pick) {
      showToast('Pick an element inside the page, not the page itself');
      return; // stay in picking mode
    }
    stopPicker();
    swallowClicksBriefly();
    // Cross-origin embed: the frame inside must stand down while its
    // <iframe> is theatered from out here.
    if (!pick.video && pick.host instanceof HTMLIFrameElement) setIframeSuppression(true);
    enterTheater(pick.video, pick.host, { explicit: !!pick.host });
    if (theater && !theater.video) {
      showToast(pick.host instanceof HTMLIFrameElement
        ? 'Theatering the embedded player — Esc exits'
        : 'No reachable video inside — theatering the element as-is (Esc exits)');
    } else if (!theater) {
      setIframeSuppression(false); // enterTheater refused — don't strand frames
      showToast('Could not theater that element');
    }
  }

  function drawPicker() {
    if (!picker) return;
    const el = picker.current;
    const show = el && el.isConnected && (() => {
      try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; }
    })();
    if (!show) {
      picker.outline.style.display = 'none';
      picker.label.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    const os = picker.outline.style;
    os.display = 'block';
    os.left = `${Math.round(r.left)}px`;
    os.top = `${Math.round(r.top)}px`;
    os.width = `${Math.round(r.width)}px`;
    os.height = `${Math.round(r.height)}px`;

    // Describe the element — tag#id.class — as plain text, no markup.
    let text = el.tagName.toLowerCase();
    if (el.id) text += `#${el.id}`;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    if (cls) text += `.${cls}`;
    picker.label.textContent = text;

    // Display before measuring — offsetWidth is 0 while hidden.
    const ls = picker.label.style;
    ls.display = 'block';
    const lw = picker.label.offsetWidth || 80;
    const lh = picker.label.offsetHeight || 22;
    const lx = Math.min(Math.max(4, r.left), Math.max(4, window.innerWidth - lw - 4));
    let ly = r.top - lh - 6;
    if (ly < 4) ly = r.top + 6; // no room above → just inside the outline
    ls.left = `${Math.round(lx)}px`;
    ls.top = `${Math.round(ly)}px`;
  }

  /**
   * The confirming click must not fall through to the site — its second
   * click of a double-click would otherwise reach the freshly theatered
   * player (pausing it, opening menus, …).
   */
  function swallowClicksBriefly() {
    const types = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'dblclick', 'contextmenu'];
    const swallow = (ev) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
    for (const t of types) window.addEventListener(t, swallow, { capture: true });
    setTimeout(() => {
      for (const t of types) window.removeEventListener(t, swallow, { capture: true });
    }, 350);
  }

  /* ----------------------------------------------------------------
   * Transient status pill (picker feedback, videoless notices).
   * Shown as a manual popover so it paints above even a top-layer
   * theater host.
   * -------------------------------------------------------------- */

  let toastEl = null;
  let toastTimer = 0;

  function showToast(text, ms = 3400) {
    try {
      if (!toastEl || !toastEl.isConnected) {
        toastEl = document.createElement('div');
        toastEl.className = CLS.toast;
        toastEl.setAttribute('popover', 'manual');
        (document.documentElement || document.body).appendChild(toastEl);
      }
      toastEl.textContent = text;
      try { if (!toastEl.matches(':popover-open')) toastEl.showPopover(); } catch { /* older engine */ }
      toastEl.classList.add(CLS.toastShown);
      clearTimeout(toastTimer);
      toastTimer = setTimeout(hideToast, ms);
    } catch { /* no UI host — stay silent */ }
  }

  function hideToast() {
    if (!toastEl) return;
    toastEl.classList.remove(CLS.toastShown);
    try { if (toastEl.matches(':popover-open')) toastEl.hidePopover(); } catch { /* ignore */ }
  }

  /**
   * Sites like YouTube cache their player layout in inline pixel styles
   * computed for the box the player had BEFORE theatering (YouTube sets
   * an inline pixel width on its control bar and inline size/offsets on
   * the video). A synthetic window resize makes that cached layout be
   * recomputed against the current box — control bars span the full
   * theater again, stale video offsets go away — and again on exit for
   * the restored page. Two pulses: now (styles apply synchronously) and
   * next frame (after layout / rescue-ladder work has settled).
   */
  function pokeResize() {
    try { window.dispatchEvent(new Event('resize')); } catch { /* ignore */ }
    // A feed may re-flow or jump to the top inside its resize handler —
    // put the theatered post back before anything else reacts to it.
    keepSlotInPlace();
    if (reanchorSettle) reanchorSettle();
  }

  /* ----------------------------------------------------------------
   * Scroll lock (with scrollbar-width compensation so the page does
   * not jump when its scrollbar disappears)
   * -------------------------------------------------------------- */
  function lockScroll() {
    const html = document.documentElement;
    const scrollbarWidth = window.innerWidth - html.clientWidth;
    scrollSave = {
      htmlOverflow: html.style.overflow,
      htmlPaddingRight: html.style.paddingRight,
      bodyOverflow: document.body ? document.body.style.overflow : '',
    };
    html.style.overflow = 'hidden';
    html.classList.add(CLS.locked);
    // Lock <body> only when it is itself the page's scroller (html at
    // 100% height, body overflow:auto). Otherwise hiding its overflow
    // turns it INTO a scroll box: on pages that size html and body to
    // the viewport (X/Twitter: both are 100vh tall) the document shrinks
    // to one screen, the browser clamps the scroll to 0 and the feed
    // jumps to the top — and stays there after exit.
    const body = document.body;
    let bodyScrolls = false;
    try { bodyScrolls = !!body && /^(auto|scroll|overlay)$/.test(getComputedStyle(body).overflowY); } catch { /* ignore */ }
    scrollSave.lockedBody = bodyScrolls;
    if (bodyScrolls) body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) html.style.paddingRight = `${scrollbarWidth}px`;
  }

  function unlockScroll() {
    if (!scrollSave) return;
    const html = document.documentElement;
    html.style.overflow = scrollSave.htmlOverflow;
    html.style.paddingRight = scrollSave.htmlPaddingRight;
    html.classList.remove(CLS.locked);
    if (document.body && scrollSave.lockedBody) document.body.style.overflow = scrollSave.bodyOverflow;
    scrollSave = null;
  }

  /* ----------------------------------------------------------------
   * Feed hold: keep a post's place in an infinite feed (X/Twitter,
   * Reddit, Facebook, …) while its video is theatered.
   *
   * Feeds are virtualized lists: every post is measured, and the posts
   * after it are positioned from those heights; posts far off screen
   * are unmounted. Theatering takes the player out of the flow
   * (position: fixed / top layer / <html>), so the post collapses, the
   * list re-flows, the synthetic resize makes it re-measure everything
   * (some feeds even scroll back to the top), and the player either
   * gets unmounted mid-theater or comes back somewhere else. So while a
   * theater is live we hook onto the post:
   *   1. freeze the size of the slot the player leaves (its parent gets
   *      a min-width/min-height of its own current box — the post keeps
   *      its height, nothing below it moves);
   *   2. keep that slot where it was on screen: whenever the page
   *      scrolls or re-flows, scroll the innermost scroller by however
   *      far the slot drifted. The feed's own scroll compensation is
   *      fine (it keeps the slot in place); a reset to the top is undone
   *      before the feed reacts to it, so the post is never unmounted;
   *   3. on exit, put the player back exactly where it was on screen —
   *      re-checked for a few frames while the feed re-renders, and
   *      dropped the moment the user scrolls for themself.
   * -------------------------------------------------------------- */
  const REANCHOR_MS = [0, 16, 60, 150, 320, 650];
  let reanchorTimers = [];
  let reanchorSettle = null; // set while an exit is still putting the post back

  function cancelReanchor() {
    for (const t of reanchorTimers) clearTimeout(t);
    reanchorTimers = [];
    if (reanchorSettle) window.removeEventListener('scroll', reanchorSettle, true);
    reanchorSettle = null;
    window.removeEventListener('wheel', cancelReanchor, true);
    window.removeEventListener('touchstart', cancelReanchor, true);
    window.removeEventListener('keydown', onReanchorKey, true);
    window.removeEventListener('mousedown', cancelReanchor, true);
  }
  function onReanchorKey(e) {
    if (e.key !== 'Escape') cancelReanchor(); // the Esc that closed us is not "the user scrolling"
  }

  /** Scrollers around el, innermost first; the page's own scroller last. */
  function scrollersAround(el) {
    const out = [];
    const root = document.scrollingElement || document.documentElement;
    let node = el ? parentDeep(el) : null;
    let guard = 0;
    while (node && node !== document.documentElement && node !== document.body && guard++ < 60) {
      if (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1) {
        let cs = null;
        try { cs = getComputedStyle(node); } catch { /* ignore */ }
        if (cs && /(auto|scroll|overlay)/.test(cs.overflowY + cs.overflowX)) out.push(node);
      }
      node = parentDeep(node);
    }
    out.push(root);
    return out;
  }

  /**
   * Scroll so `el` sits at (top, left) on screen again. Returns true
   * if it had to move. The innermost scroller that can still move takes
   * the correction; whatever it cannot absorb goes to the next one out.
   */
  function scrollElTo(el, top, left, scrollers) {
    if (!el || !el.isConnected) return false;
    let r = el.getBoundingClientRect();
    let dy = r.top - top;
    let dx = r.left - left;
    if (Math.abs(dy) < 1 && Math.abs(dx) < 1) return false;
    for (const s of scrollers) {
      if (!s.isConnected) continue;
      s.scrollTop += dy;
      s.scrollLeft += dx;
      r = el.getBoundingClientRect();
      dy = r.top - top;
      dx = r.left - left;
      if (Math.abs(dy) < 1 && Math.abs(dx) < 1) break;
    }
    return true;
  }

  /** While theatered: the slot stays put on screen. */
  function keepSlotInPlace() {
    const h = feedHold;
    if (!h || !h.slot) return;
    scrollElTo(h.slot, h.slotTop, h.slotLeft, h.scrollers);
  }

  function holdLoop() {
    if (!feedHold) return;
    keepSlotInPlace();
    feedHold.raf = requestAnimationFrame(holdLoop);
  }

  /** px of padding + border, for content-box min-sizes. */
  function boxExtra(cs, axis) {
    const n = (v) => parseFloat(v) || 0;
    return axis === 'h'
      ? n(cs.paddingTop) + n(cs.paddingBottom) + n(cs.borderTopWidth) + n(cs.borderBottomWidth)
      : n(cs.paddingLeft) + n(cs.paddingRight) + n(cs.borderLeftWidth) + n(cs.borderRightWidth);
  }

  function holdFeedSlot(host) {
    cancelReanchor(); // a previous exit's re-anchoring must not run under this theater
    if (feedHold) releaseFeedSlot(false);
    let slot = host.parentElement;
    if (slot === document.body || slot === document.documentElement) slot = null;
    const hr = host.getBoundingClientRect();
    const hold = {
      host,
      slot,
      hostTop: hr.top,
      hostLeft: hr.left,
      slotTop: 0,
      slotLeft: 0,
      slotStyle: null,
      scrollers: scrollersAround(host),
      raf: 0,
    };
    if (slot) {
      const sr = slot.getBoundingClientRect();
      hold.slotTop = sr.top;
      hold.slotLeft = sr.left;
      let hostCs = null;
      let slotCs = null;
      try { hostCs = getComputedStyle(host); slotCs = getComputedStyle(slot); } catch { /* ignore */ }
      // An out-of-flow player (absolute/fixed) never held the slot open.
      const inFlow = !hostCs || !/^(absolute|fixed)$/.test(hostCs.position);
      if (inFlow && slotCs && sr.width > 0 && sr.height > 0) {
        const contentBox = slotCs.boxSizing !== 'border-box';
        const w = sr.width - (contentBox ? boxExtra(slotCs, 'w') : 0);
        const hgt = sr.height - (contentBox ? boxExtra(slotCs, 'h') : 0);
        hold.slotStyle = {
          minW: slot.style.getPropertyValue('min-width'),
          minWPri: slot.style.getPropertyPriority('min-width'),
          minH: slot.style.getPropertyValue('min-height'),
          minHPri: slot.style.getPropertyPriority('min-height'),
          hadStyleAttr: slot.hasAttribute('style'),
        };
        slot.style.setProperty('min-width', `${Math.max(0, w)}px`, 'important');
        slot.style.setProperty('min-height', `${Math.max(0, hgt)}px`, 'important');
      }
    }
    feedHold = hold;
    // Capture on window: runs before the feed's own scroll handlers, so a
    // reset to the top is undone before the feed unmounts the post.
    window.addEventListener('scroll', keepSlotInPlace, { capture: true, passive: true });
    hold.raf = requestAnimationFrame(holdLoop);
  }

  /** @param {boolean} reanchor scroll the player back to where it was */
  function releaseFeedSlot(reanchor = true) {
    const hold = feedHold;
    if (!hold) return;
    feedHold = null;
    cancelAnimationFrame(hold.raf);
    window.removeEventListener('scroll', keepSlotInPlace, { capture: true });

    const { slot, slotStyle } = hold;
    if (slotStyle && slot) {
      try {
        if (slotStyle.minW) slot.style.setProperty('min-width', slotStyle.minW, slotStyle.minWPri);
        else slot.style.removeProperty('min-width');
        if (slotStyle.minH) slot.style.setProperty('min-height', slotStyle.minH, slotStyle.minHPri);
        else slot.style.removeProperty('min-height');
        if (!slotStyle.hadStyleAttr && !slot.style.cssText) slot.removeAttribute('style');
      } catch { /* ignore */ }
    }
    if (!reanchor) return;

    // The player itself is the anchor; its slot if the player is gone.
    const settle = () => {
      if (feedHold) return; // a new theater took over
      if (hold.host.isConnected) scrollElTo(hold.host, hold.hostTop, hold.hostLeft, hold.scrollers);
      else if (hold.slot) scrollElTo(hold.slot, hold.slotTop, hold.slotLeft, hold.scrollers);
    };
    settle();
    reanchorSettle = settle;
    window.addEventListener('scroll', settle, { capture: true, passive: true });
    // Feeds re-measure and re-render over the next frames — follow them,
    // unless the user starts scrolling on their own.
    window.addEventListener('wheel', cancelReanchor, { capture: true, passive: true });
    window.addEventListener('touchstart', cancelReanchor, { capture: true, passive: true });
    window.addEventListener('keydown', onReanchorKey, true);
    window.addEventListener('mousedown', cancelReanchor, true);
    reanchorTimers = REANCHOR_MS.map((ms) => setTimeout(() => requestAnimationFrame(settle), ms));
    reanchorTimers.push(setTimeout(cancelReanchor, REANCHOR_MS[REANCHOR_MS.length - 1] + 100));
  }

  /* ================================================================
   * Global listeners
   * ================================================================ */

  window.addEventListener('mousemove', (e) => {
    mouse.x = e.clientX;
    mouse.y = e.clientY;
    mouse.inside = true;
    mouse.movedAt = Date.now();
    schedulePositionUpdate();
    // Re-check once the cursor has rested: buttons fade out on idle,
    // like a player's own controls.
    clearTimeout(mouse.idleTimer);
    mouse.idleTimer = setTimeout(schedulePositionUpdate, IDLE_HIDE_MS + 30);
  }, { passive: true });

  // The cursor left this document (to the browser UI, another split-view
  // pane, or the OS). No mousemove ever reports that — the old code kept
  // the last in-video coordinates forever, so the button stayed up after
  // you moved away. Moving INTO a child <iframe> reports relatedTarget =
  // the iframe instead; the hit test in pointerOverVideo() covers that.
  document.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget) { mouse.inside = false; schedulePositionUpdate(); }
  }, { capture: true, passive: true });
  window.addEventListener('blur', () => { mouse.inside = false; schedulePositionUpdate(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { mouse.inside = false; schedulePositionUpdate(); }
  });

  // capture → catches scrolls of inner containers too
  window.addEventListener('scroll', schedulePositionUpdate, { capture: true, passive: true });
  window.addEventListener('resize', schedulePositionUpdate);

  // Escape exits locally; from the top frame it also asks background to
  // fan out a force-exit so a theater inside another frame closes too.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (picker) return; // the picker's own handler cancels the pick
    if (theater && siteMenuHasFocus()) return; // Esc closes the player's menu first
    if (theater) {
      e.preventDefault();
      e.stopPropagation();
      exitTheater();
      return;
    }
    // Top frame, or a frame whose <iframe> is theatered by the parent:
    // fan a force-exit out so the live theater closes wherever it is.
    if (window.top === window || iframeTheaterAbove) {
      try { ext.runtime.sendMessage({ type: 'ffs:esc-request' }).catch(noopCatch); } catch { /* noop */ }
    }
  }, true);

  /* ----------------------------------------------------------------
   * Theater keys (setting: theaterKeys), only while a theater with a
   * video is live, only unmodified, never while typing in a field:
   *   Z      cycle the picture fit
   *   [ ]    slower / faster      \  back to 1×
   *   P      picture-in-picture (leaves the theater)
   * Matched by physical key (e.code) so non-US layouts work; e.key is
   * the fallback for synthetic events without a code.
   * -------------------------------------------------------------- */

  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

  function theaterKeyAction(e) {
    const k = (e.key || '').toLowerCase();
    if (e.code === 'KeyZ' || k === 'z') return 'fit';
    if (e.code === 'BracketLeft' || k === '[') return 'slower';
    if (e.code === 'BracketRight' || k === ']') return 'faster';
    if (e.code === 'Backslash' || k === '\\') return 'normal';
    if (e.code === 'KeyP' || k === 'p') return 'pip';
    return null;
  }

  window.addEventListener('keydown', (e) => {
    if (!theater || !theater.video || picker || !settings.theaterKeys) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const action = theaterKeyAction(e);
    if (!action) return;
    if (isEditableTarget(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat && (action === 'fit' || action === 'pip')) return;
    if (action === 'fit') cycleFit();
    else if (action === 'pip') enterPictureInPicture(theater.video);
    else stepSpeed(theater.video, action);
  }, true);

  function stepSpeed(video, action) {
    const cur = video.playbackRate || 1;
    let next = 1;
    if (action === 'faster') next = SPEEDS.find((s) => s > cur + 1e-6) ?? SPEEDS[SPEEDS.length - 1];
    else if (action === 'slower') next = [...SPEEDS].reverse().find((s) => s < cur - 1e-6) ?? SPEEDS[0];
    try { video.playbackRate = next; } catch { /* site guards it */ }
    showToast(`Speed ${video.playbackRate}×`, 1200);
  }

  /**
   * Picture-in-picture: the theater is closed first (the video leaves
   * the page for its own window, the theater would be an empty black
   * box). Firefox has no PiP API for pages, only its own PiP button.
   */
  async function enterPictureInPicture(video) {
    if (!document.pictureInPictureEnabled || typeof video.requestPictureInPicture !== 'function' ||
        video.disablePictureInPicture) {
      showToast(document.pictureInPictureEnabled === undefined
        ? 'Picture-in-picture: use the browser\'s own PiP button on the video'
        : 'This video does not allow picture-in-picture', 2600);
      return;
    }
    exitTheater();
    try { await video.requestPictureInPicture(); }
    catch { showToast('Picture-in-picture was refused', 2000); }
  }

  function isEditableTarget(e) {
    const t = (e.composedPath && e.composedPath()[0]) || e.target;
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable) return true;
    const tag = t.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = (t.type || 'text').toLowerCase();
      return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'image', 'color', 'file'].includes(type);
    }
    return false;
  }

  /**
   * Is a site menu / dialog inside the theater focused (YouTube's
   * settings menu, a quality picker, …)? Then Escape belongs to it.
   */
  function siteMenuHasFocus() {
    try {
      const a = document.activeElement;
      return !!(a && a !== theater.host && theater.host.contains(a) &&
        a.closest('[role="menu"], [role="menuitem"], [role="dialog"], [role="listbox"], [role="menuitemradio"]'));
    } catch { return false; }
  }

  const INTERACTIVE_SEL =
    'button, a[href], input, select, textarea, label, [contenteditable=""], [contenteditable="true"], ' +
    '[role="button"], [role="slider"], [role="menu"], [role="menuitem"], [role="menuitemradio"], ' +
    '[role="menuitemcheckbox"], [role="checkbox"], [role="switch"], [role="tab"], [role="listbox"], ' +
    '[role="option"], [role="progressbar"], [role="dialog"]';

  /**
   * Double-click exits — but only on the picture itself. It used to
   * exit on a double-click ANYWHERE in the host, so two quick clicks on
   * the player's own controls (scrubbing the seek bar, nudging volume,
   * skip buttons) threw you out of theater mode: the player "didn't
   * take input". Controls are recognised by tag/ARIA role, and by size
   * (anything much smaller than the picture is chrome, not the video).
   */
  function isVideoSurface(path) {
    const { host, video } = theater;
    for (const node of path) {
      if (node === host) break;
      if (!(node instanceof Element)) continue;
      if (node === video) return true;
      if (node.matches && node.matches(INTERACTIVE_SEL)) return false;
    }
    const target = path.find((n) => n instanceof Element);
    if (!target) return false;
    if (target === host || target === video) return true;
    try {
      const tr = target.getBoundingClientRect();
      const hr = host.getBoundingClientRect();
      return tr.width * tr.height >= 0.4 * hr.width * hr.height;
    } catch { return false; }
  }

  document.addEventListener('dblclick', (e) => {
    if (!theater || picker) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    if (!path.includes(theater.host)) return;
    if (!theater.videoless && !isVideoSurface(path)) return; // a control — let the player have it
    e.preventDefault();
    e.stopPropagation();
    exitTheater();
  }, true);

  /* ----------------------------------------------------------------
   * Native fullscreen → theater redirect
   *
   * Primary path: injected.js (page world) swallows the
   * requestFullscreen call and dispatches this bubbling DOM event.
   * e.target is the element fullscreen was requested on (a <video> or
   * its player container). We TOGGLE so a second fullscreen press
   * (e.g. YouTube's F key) exits cleanly.
   * -------------------------------------------------------------- */
  document.addEventListener('ffs:request-theater', (e) => {
    if (!settings.preventNativeFullscreen || !extensionActiveHere()) return;
    // The parent frame is theatering this frame's <iframe>: a fullscreen
    // press here means "toggle" — forward it as an exit request instead
    // of opening a competing local theater.
    if (iframeTheaterAbove) {
      try { ext.runtime.sendMessage({ type: 'ffs:esc-request' }).catch(noopCatch); } catch { /* noop */ }
      return;
    }
    // A fullscreen press while theater is open means "exit" (bug #1) —
    // works even if the host was re-parented out of its original place.
    if (theater) { exitTheater(); return; }

    // e.target is the element fullscreen was requested on — the player
    // CONTAINER for custom players (its own controls stay usable), or
    // the <video> itself for native ones. Page-level targets (YouTube
    // fullscreens <html>) resolve to the best video + its player host.
    enterFromTarget(theaterFromTarget(e.target));
  }, true);

  /**
   * Safety net: if real fullscreen still slipped through (page cached
   * the original method, CSP blocked injection, …), back out of it.
   * A fullscreen press while theater is open means "exit"; otherwise
   * reroute into theater mode.
   */
  document.addEventListener('fullscreenchange', () => {
    if (!settings.preventNativeFullscreen || !extensionActiveHere()) return;
    const el = document.fullscreenElement;
    if (!el) return;

    const video = el instanceof HTMLVideoElement
      ? el
      : (typeof el.querySelector === 'function' ? el.querySelector('video') : null);
    const canvasPick = !video && !theater && theaterFromTarget(el);
    if (!video && !theater && !(canvasPick && canvasPick.host)) return; // full-page fullscreen of something else — not ours

    try { document.exitFullscreen().catch(noopCatch); } catch { /* ignore */ }
    if (theater) { exitTheater(); return; }
    // Let the site's own fullscreen → normal re-layout finish before we
    // measure and elevate its player, or we'd theater a mid-transition
    // layout (YouTube moves its player between containers on fullscreen).
    setTimeout(() => {
      if (theater || !extensionActiveHere()) return;
      const pick = theaterFromTarget(el);
      if (pick.video && pick.video.isConnected) {
        enterTheater(pick.video, pick.host && pick.host.isConnected ? pick.host : null);
      } else if (!pick.video && pick.host && pick.host.isConnected) {
        enterTheater(null, pick.host, { explicit: true });
      }
    }, 120);
  }, true);

  /* ================================================================
   * Messaging protocol with background.js
   *
   *   ffs:probe       bg → frames   "report your best video"
   *   ffs:report      frame → bg    { requestId, score, active }
   *   ffs:toggle      bg → frame    "toggle your best video"
   *   ffs:force-exit  bg → frames   used for cross-frame Escape
   *   ffs:state / esc-request       frame → bg
   *   ffs:site-info   popup → frame "what host is this page?" (top frame answers)
   *   ffs:start-picker popup → frames "arm the element picker" (top frame acts)
   *   ffs:iframe-theater frame → bg → frames  an <iframe> is theatered
   *                      from its parent frame — stand down until it ends
   * ================================================================ */

  /** Score = visible viewport share, boosted while playing / hovered. */
  function candidateScore(video) {
    if (!video.isConnected) return 0;
    const r = video.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const ix = Math.min(r.right, vw) - Math.max(r.left, 0);
    const iy = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (ix <= 0 || iy <= 0) return 0;
    let score = ((ix * iy) / (vw * vh)) * 100;
    if (!video.paused && !video.ended && video.readyState >= 2) score *= 3;
    if (pointNearRect(mouse.x, mouse.y, r, 24)) score *= 1.25;
    return score;
  }

  function bestCandidate() {
    let best = null;
    let bestScore = 0;
    for (const video of tracked.keys()) {
      const s = candidateScore(video);
      if (s > bestScore) { bestScore = s; best = video; }
    }
    return bestScore > 0 ? best : null;
  }

  function toggleBestVideoInThisFrame() {
    if (theater) { exitTheater(); return; }
    const video = bestCandidate();
    if (video) enterTheater(video);
  }

  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'ffs:probe': {
        const best = bestCandidate();
        const payload = {
          type: 'ffs:report',
          requestId: msg.requestId,
          // A frame that already owns the theater always wins the round-trip.
          score: theater ? Number.MAX_SAFE_INTEGER : (best ? candidateScore(best) : 0),
          active: !!theater,
        };
        Promise.resolve().then(() => {
          try { ext.runtime.sendMessage(payload).catch(noopCatch); } catch { /* noop */ }
        });
        break;
      }

      case 'ffs:toggle':
        toggleBestVideoInThisFrame();
        break;

      case 'ffs:force-exit':
        if (theater) exitTheater();
        break;

      // The popup asks the TOP frame which site this is and whether the
      // extension is active here. Other frames stay silent so the popup
      // always describes the page's own host.
      // sendResponse (not a returned Promise): Chromium ignores Promises
      // returned from onMessage listeners.
      case 'ffs:site-info': {
        if (window.top !== window) return undefined;
        sendResponse({
          hostname: currentHostname(),
          active: extensionActiveHere(),
          theaterActive: !!theater,
        });
        return undefined;
      }

      // Control panel's "Player layer" card. Only the frame that owns the
      // live theater answers (it may be an embed, not the top frame).
      case 'ffs:host-info':
        if (!theater) return undefined;
        sendResponse(theaterInfo());
        return undefined;

      case 'ffs:host-step':
        if (!theater) return undefined;
        stepLayer(msg.dir);
        sendResponse(theaterInfo());
        return undefined;

      case 'ffs:host-save':
        if (!theater) return undefined;
        saveLayerRule().then(() => sendResponse(theaterInfo()), () => sendResponse(theaterInfo()));
        return true; // async sendResponse

      case 'ffs:host-auto':
        if (!theater) return undefined;
        clearLayerRule().then(() => sendResponse(theaterInfo()), () => sendResponse(theaterInfo()));
        return true;

      // Right-click → "Fake fullscreen this video" (background routes it
      // to the frame the menu was opened in).
      case 'ffs:context-video': {
        const video = videoFromContextTarget();
        if (theater && (!video || theater.video === video)) exitTheater();
        else if (video) enterTheater(video);
        else showToast('No video under the cursor — try “Select element…” in the toolbar panel');
        break;
      }

      // The popup's "Select element…" button. Only the top frame arms a
      // picker — the mouse only ever interacts with the top document.
      case 'ffs:start-picker':
        startPicker();
        break;

      // An <iframe> of this frame was theatered by the picker from the
      // parent frame (or was released): stand down / resume locally.
      // active:true while our own iframe-theater is live is our own echo.
      case 'ffs:iframe-theater':
        if (msg.active && theater && theater.theatersIframe) break;
        iframeTheaterAbove = !!msg.active;
        if (iframeTheaterAbove && theater) exitTheater();
        schedulePositionUpdate();
        break;
    }
  });

  function notifyActive(active) {
    try { ext.runtime.sendMessage({ type: 'ffs:state', active }).catch(noopCatch); } catch { /* noop */ }
  }

  /* ================================================================
   * Boot
   * ================================================================ */

  // The page-world patch (injected.js) is installed by the manifest's
  // MAIN-world content script. Load settings, then flag interception on
  // <html data-ffs-prevent> so the patch starts redirecting.
  loadSettings().then(syncPreventFlag).catch(noopCatch);

  // Cheap periodic sweep (shallow) between mutation-driven deep scans.
  setInterval(() => scan(false), 2500);

  function boot() {
    buildOverlayAndListeners();
  }

  function buildOverlayAndListeners() {
    overlay = document.createElement('div');
    overlay.className = CLS.overlay;
    overlay.addEventListener('click', () => {
      if (settings.clickOutsideExits) exitTheater();
    });
    (document.documentElement || document.body).appendChild(overlay);
    applyDimLevel();

    // React to dynamically inserted players (SPA navigations, lazy players).
    const mo = new MutationObserver(() => {
      clearTimeout(boot.__scanTimer);
      boot.__scanTimer = setTimeout(() => scan(true), 150);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    scan(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
