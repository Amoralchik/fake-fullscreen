/**
 * Fake Fullscreen — the picture: fit and speed remembered per site, zoom and pan.
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.view = (c) => {
    const { currentHostname, getStorageArea, noopCatch, showToast, t } = c;

    /* ----------------------------------------------------------------
     * Per-site memory (settings.sitePrefs, on with settings.rememberSite)
     * -------------------------------------------------------------- */

    const sitePref = (key) => (c.settings.rememberSite
      ? globalThis.FFS_sitePref(c.settings.sitePrefs, currentHostname(), key) : undefined);

    const effectiveFit = () => sitePref('fit') || c.settings.fitMode;

    let writes = Promise.resolve(); // one read-modify-write at a time

    /** Remember a value for this site; `fallback` is what it'd get anyway. */
    function savePref(key, value, fallback) {
      const host = currentHostname();
      const { FFS_withSitePref } = globalThis;
      c.settings.sitePrefs = FFS_withSitePref(c.settings.sitePrefs, host, key, value, fallback);
      writes = writes.then(async () => {
        const area = await getStorageArea();
        const { sitePrefs } = await area.get({ sitePrefs: [] });
        await area.set({ sitePrefs: FFS_withSitePref(sitePrefs, host, key, value, fallback) });
      }).catch(noopCatch); // the session still has it
    }

    /** Choose a fit: for this site, or everywhere when memory is off. */
    function saveFit(fit) {
      if (c.settings.rememberSite && currentHostname()) {
        savePref('fit', fit, c.settings.fitMode);
        return;
      }
      c.settings.fitMode = fit;
      getStorageArea().then((area) => area.set({ fitMode: fit })).catch(noopCatch);
    }

    let speedTimer = 0;
    /** Debounced: a held key steps many times, sync storage limits writes. */
    function rememberSpeed(rate) {
      if (!c.settings.rememberSite || !currentHostname()) return;
      clearTimeout(speedTimer);
      speedTimer = setTimeout(() => savePref('speed', rate, 1), 500);
    }

    const speedSetFor = new WeakMap(); // video → the src it was applied to

    /** Bring back the site's speed: on enter, and for each new source. */
    function applySavedSpeed(video, onlyNewSource = false) {
      const src = video.currentSrc || video.src || '';
      if (onlyNewSource && speedSetFor.get(video) === src) return;
      speedSetFor.set(video, src);
      const rate = sitePref('speed');
      if (!rate || video.playbackRate === rate || video.duration === Infinity) return; // live: nothing to speed up
      try { video.playbackRate = rate; } catch { return; }
      showToast(t('toastSpeed', video.playbackRate), 1200);
    }

    /* ----------------------------------------------------------------
     * Zoom and pan — for black bars baked into the picture. Applied with
     * the individual `scale` / `translate` properties (content.css reads
     * the variables), so a site's own `transform` is left alone. Lasts
     * until the theater closes.
     * -------------------------------------------------------------- */

    const MAX_ZOOM = 4;
    let zoom = null; // { video, bare, hadStyle, s, x, y, drag }

    function startZoom() {
      const th = c.theater;
      if (!th || !th.video) return;
      const { video, host } = th;
      zoom = { video, bare: host === video, hadStyle: video.hasAttribute('style'), s: 1, x: 0, y: 0, drag: null };
      // Non-passive wheel listeners slow page scrolling: only in theater.
      window.addEventListener('wheel', onWheel, { capture: true, passive: false });
      for (const type of DRAG_EVENTS) window.addEventListener(type, onDrag, true);
    }

    function stopZoom() {
      if (!zoom) return;
      window.removeEventListener('wheel', onWheel, { capture: true });
      for (const type of DRAG_EVENTS) window.removeEventListener(type, onDrag, true);
      const { video, hadStyle } = zoom;
      zoom.s = 1;
      paint();
      if (!hadStyle && !video.getAttribute('style')) video.removeAttribute('style');
      zoom = null;
    }

    const isZoomed = () => !!zoom && zoom.s > 1;

    function paint() {
      const { video, bare, s } = zoom;
      const { style } = video;
      if (s <= 1) {
        zoom.x = zoom.y = 0;
        delete video.dataset.ffsZoom;
        for (const p of ['--ffs-zoom', '--ffs-pan', '--ffs-clip']) style.removeProperty(p);
        return;
      }
      const w = video.offsetWidth;
      const h = video.offsetHeight;
      const mx = ((s - 1) * w) / 2; // how far the picture reaches past its box
      const my = ((s - 1) * h) / 2;
      const x = zoom.x = Math.min(mx, Math.max(-mx, zoom.x));
      const y = zoom.y = Math.min(my, Math.max(-my, zoom.y));
      style.setProperty('--ffs-zoom', String(s));
      style.setProperty('--ffs-pan', `${x}px ${y}px`);
      // A container host clips; a bare video must clip itself (its own,
      // unscaled pixels) or it would cover a docked chat.
      if (bare) style.setProperty('--ffs-clip', `inset(${(my - y) / s}px ${(mx + x) / s}px ${(my + y) / s}px ${(mx - x) / s}px)`);
      video.dataset.ffsZoom = '1';
    }

    /** Zoom to scale s, keeping the picture under (cx, cy) in place. */
    function zoomTo(s, cx, cy) {
      if (!zoom) return;
      const next = Math.round(Math.min(MAX_ZOOM, Math.max(1, s)) * 1000) / 1000;
      if (cx !== undefined) {
        const r = zoom.video.getBoundingClientRect();
        const qx = cx - (r.left + r.width / 2 - zoom.x); // from the unpanned center
        const qy = cy - (r.top + r.height / 2 - zoom.y);
        zoom.x = qx - ((qx - zoom.x) * next) / zoom.s;
        zoom.y = qy - ((qy - zoom.y) * next) / zoom.s;
      } else {
        zoom.x *= next / zoom.s;
        zoom.y *= next / zoom.s;
      }
      zoom.s = next;
      paint();
      showToast(t('toastZoom', Math.round(next * 100)), 1000);
    }

    const zoomStep = (dir) => { if (zoom) zoomTo(zoom.s + dir * 0.05); };
    const zoomReset = () => zoomTo(1);

    /** Shift+arrows: look further that way. */
    function panStep(dx, dy) {
      zoom.x -= dx * zoom.video.offsetWidth * 0.04;
      zoom.y -= dy * zoom.video.offsetHeight * 0.04;
      paint();
    }

    const onPicture = (e) => c.theater && e.composedPath().includes(c.theater.host);

    /** Ctrl+wheel; browsers report a trackpad pinch the same way. */
    function onWheel(e) {
      if (!zoom || !e.ctrlKey || !c.settings.theaterKeys || !onPicture(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      zoomTo(zoom.s * Math.exp(-Math.min(30, Math.max(-30, px)) * 0.003), e.clientX, e.clientY);
    }

    const DRAG_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click'];

    /** Ctrl/Cmd+drag moves a zoomed picture; the player never sees it. */
    function onDrag(e) {
      if (!zoom) return;
      const { drag } = zoom;
      if (!drag) {
        if (e.type !== 'pointerdown' || e.button !== 0 || !(e.ctrlKey || e.metaKey) || !isZoomed() ||
            !c.settings.theaterKeys || !onPicture(e)) return;
        zoom.drag = { x: e.clientX - zoom.x, y: e.clientY - zoom.y };
      } else if (e.type === 'pointermove') {
        zoom.x = e.clientX - drag.x;
        zoom.y = e.clientY - drag.y;
        paint();
      } else if (e.type === 'pointerup' || e.type === 'pointercancel') {
        // The click that ends the drag still belongs to it.
        setTimeout(() => { if (zoom && zoom.drag === drag) zoom.drag = null; }, 0);
      }
      e.preventDefault();
      e.stopPropagation();
    }

    window.addEventListener('resize', () => { if (isZoomed()) paint(); });

    return {
      effectiveFit, saveFit, rememberSpeed, applySavedSpeed,
      startZoom, stopZoom, isZoomed, zoomStep, zoomReset, panStep,
    };
  };
})();
