/**
 * Fake Fullscreen — keep a chat (or any element) beside the theater.
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.dock = (c) => {
    const {
      CLS, bestCandidate, containsDeep, currentHostname, enterTheater, getStorageArea,
      isPageLevel, parentDeep, pokeResize, setIframeSuppression, showToast, startPicker, t,
    } = c;

    /* ----------------------------------------------------------------
     * The tab is split into two boxes: the theater host gets one, the
     * docked element the other (content.css reads the --ffs-box-* and
     * --ffs-dock-* variables on <html>). The element is lifted into the
     * top layer as a manual popover: it never moves in the DOM, because
     * re-parenting would reload a chat <iframe>.
     *
     * Side by side normally; in a narrow pane the chat goes below.
     * -------------------------------------------------------------- */

    const MIN_W = 200;
    let dock = null;      // { el, handle, width, popoverAttr }
    let chosen = null;    // element picked on this page (it may have no selector)
    let chosenWidth = 0;
    let hidden = false;   // toggled off with the key, until toggled on

    const vars = document.documentElement.style;
    const VARS = ['box-x', 'box-w', 'box-h', 'dock-x', 'dock-y', 'dock-w', 'dock-h', 'dock-bg', 'dock-fg', 'dock-pad'];
    const setVar = (name, value) => vars.setProperty(`--ffs-${name}`, value);

    const dockRule = () => globalThis.FFS_bestRule(c.settings.siteDocks, currentHostname());

    function firstVisible(selector) {
      try {
        for (const el of document.querySelectorAll(selector)) {
          const r = el.getBoundingClientRect();
          if (r.width >= 80 && r.height >= 80) return el; // a collapsed chat is just a bar
        }
      } catch { /* invalid selector */ }
      return null;
    }

    function findDock() {
      if (chosen && chosen.isConnected) return chosen;
      const rule = dockRule();
      return rule ? firstVisible(rule.selector) : null;
    }

    /** The live chat of a site we know. */
    function knownChat() {
      const known = globalThis.FFS_bestRule(globalThis.FFS_KNOWN_CHATS, currentHostname());
      return known ? firstVisible(known.selector) : null;
    }

    /** Side by side with the player: neither may contain the other. */
    function fits(el) {
      const { host, video } = c.theater;
      return !isPageLevel(el) && !containsDeep(host, el) && !containsDeep(el, host) &&
        !(video && containsDeep(el, video));
    }

    /** The color behind an element: the popover UA style would hide it. */
    function backgroundOf(el) {
      for (let n = el; n; n = parentDeep(n)) {
        const bg = getComputedStyle(n).backgroundColor;
        if (bg && bg !== 'transparent' && !/^rgba\(.*, 0\)$/.test(bg)) return bg;
      }
      return 'Canvas';
    }

    function openPopover(el) {
      try { if (!el.matches(':popover-open')) el.showPopover(); } catch { /* z-index has to do */ }
    }
    function closePopover(el) {
      try { if (el.matches(':popover-open')) el.hidePopover(); } catch { /* ignore */ }
    }

    /** Dock this page's element, if there is one. Called on every enter. */
    function attachDock() {
      if (dock || hidden || !c.theater) return false;
      const el = findDock();
      if (!el || !fits(el)) return false;

      const rule = dockRule();
      const style = getComputedStyle(el);
      const natural = Math.min(480, Math.max(280, el.getBoundingClientRect().width));
      setVar('dock-bg', backgroundOf(el));
      setVar('dock-fg', style.color);
      setVar('dock-pad', style.padding || '0px');
      dock = {
        el,
        handle: makeHandle(),
        width: (el === chosen && chosenWidth) || (rule && rule.width) || natural,
        popoverAttr: el.getAttribute('popover'),
      };
      layout();
      el.classList.add(CLS.dock);
      if (typeof el.showPopover === 'function') {
        el.setAttribute('popover', 'manual');
        openPopover(el);
      }
      document.documentElement.appendChild(dock.handle);
      raiseDock();
      return true;
    }

    function detachDock() {
      if (!dock) return;
      const { el, handle, popoverAttr } = dock;
      dock = null;
      closePopover(el);
      if (popoverAttr === null) el.removeAttribute('popover');
      else el.setAttribute('popover', popoverAttr);
      el.classList.remove(CLS.dock);
      handle.remove();
      for (const name of VARS) vars.removeProperty(`--ffs-${name}`);
    }

    /** The resize handle must stay above a host that joined the top layer. */
    function raiseDock() {
      if (!dock || typeof dock.handle.showPopover !== 'function') return;
      closePopover(dock.handle);
      openPopover(dock.handle);
    }

    const isStacked = () => window.innerWidth < 640 || window.innerWidth < window.innerHeight * 0.95;

    function layout() {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const stacked = isStacked();
      dock.handle.hidden = stacked;
      if (stacked) {
        const v = c.theater && c.theater.video;
        const ratio = v && v.videoWidth ? v.videoHeight / v.videoWidth : 9 / 16;
        const h = Math.round(Math.min(vh * 0.65, Math.max(vh * 0.25, vw * ratio)));
        place(0, vw, h, 0, h, vw, vh - h);
        return;
      }
      const w = Math.round(Math.max(Math.min(MIN_W, vw * 0.6), Math.min(dock.width, vw * 0.6)));
      const left = c.settings.dockSide === 'left';
      place(left ? w : 0, vw - w, vh, left ? 0 : vw - w, 0, w, vh);
      dock.handle.style.left = `${(left ? w : vw - w) - 4}px`;
    }

    function place(bx, bw, bh, dx, dy, dw, dh) {
      const px = { 'box-x': bx, 'box-w': bw, 'box-h': bh, 'dock-x': dx, 'dock-y': dy, 'dock-w': dw, 'dock-h': dh };
      for (const [name, value] of Object.entries(px)) setVar(name, `${value}px`);
      if (dock) dock.box = { left: bx, top: 0, right: bx + bw, bottom: bh, width: bw, height: bh };
    }

    /** The part of the tab the theater fills. */
    function theaterBox() {
      if (dock && dock.box) return dock.box;
      const w = window.innerWidth;
      const h = window.innerHeight;
      return { left: 0, top: 0, right: w, bottom: h, width: w, height: h };
    }

    /* ---- resize handle -------------------------------------------- */

    function makeHandle() {
      const handle = document.createElement('div');
      handle.className = CLS.dockHandle;
      handle.setAttribute('popover', 'manual');
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-orientation', 'vertical');
      handle.setAttribute('aria-label', t('dockResize'));
      handle.title = t('dockResize');
      handle.tabIndex = 0;
      let dragging = false;
      const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
      const resizeTo = (x) => {
        dock.width = Math.round(Math.max(MIN_W, Math.min(window.innerWidth * 0.6,
          c.settings.dockSide === 'left' ? x : window.innerWidth - x)));
        layout();
      };
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        stop(e);
        dragging = true;
        try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      });
      handle.addEventListener('pointermove', (e) => { if (dragging && dock) { stop(e); resizeTo(e.clientX); } });
      const end = (e) => {
        if (!dragging) return;
        stop(e);
        dragging = false;
        if (dock) { pokeResize(); saveWidth(); }
      };
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
      handle.addEventListener('keydown', (e) => {
        const dir = { ArrowLeft: -20, ArrowRight: 20 }[e.key];
        if (!dir || !dock || e.shiftKey) return;
        stop(e);
        resizeTo(dock.handle.getBoundingClientRect().left + 4 + dir);
        pokeResize();
        saveWidth();
      });
      return handle;
    }

    let widthTimer = 0;
    function saveWidth() {
      const { width, el } = dock;
      if (el === chosen) chosenWidth = width;
      const rule = dockRule();
      if (!rule) return;
      clearTimeout(widthTimer);
      widthTimer = setTimeout(() => {
        updateRules((rules) => rules.map((r) => (r.domain === rule.domain ? { ...r, width } : r)));
      }, 400);
    }

    async function updateRules(change) {
      try {
        const area = await getStorageArea();
        const { siteDocks } = await area.get({ siteDocks: [] });
        const next = change(siteDocks);
        c.settings.siteDocks = next;
        await area.set({ siteDocks: next });
      } catch { /* the page still has it */ }
    }

    /* ---- choosing what to dock ------------------------------------- */

    /** A selector that finds el again on the next page, or null. */
    function dockSelector(el) {
      const esc = (v) => CSS.escape(v);
      const generated = /\d{3,}/;
      const tag = el.tagName.toLowerCase();
      const candidates = [];
      if (el.id && !generated.test(el.id)) candidates.push(`#${esc(el.id)}`);
      for (const attr of ['data-a-target', 'data-testid', 'data-test-selector']) {
        const v = el.getAttribute(attr);
        if (v && !generated.test(v)) candidates.push(`${tag}[${attr}="${esc(v)}"]`);
      }
      const classes = [...el.classList].filter((k) => !k.startsWith('ffs-') && !generated.test(k));
      if (classes.length) candidates.push(`${tag}.${classes.slice(0, 3).map(esc).join('.')}`);
      if (tag.includes('-')) candidates.push(tag); // custom elements
      for (const sel of candidates) {
        try { if (document.querySelector(sel) === el) return sel; } catch { /* next */ }
      }
      return null;
    }

    /**
     * The picker lands on whatever is under the cursor, often one chat
     * line. Grow to its panel: similar width, at most a screen tall, and
     * never around a video.
     */
    function panelAround(el) {
      if (!el || isPageLevel(el)) return el;
      let best = el;
      for (let n = el.parentElement; n && !isPageLevel(n); n = n.parentElement) {
        const r = n.getBoundingClientRect();
        const b = best.getBoundingClientRect();
        if (r.width > window.innerWidth * 0.6 || r.width > Math.max(b.width * 1.3, b.width + 80)) break;
        if (r.height > window.innerHeight * 1.05 && b.height >= 200) break;
        if (n.querySelector('video')) break;
        best = n;
      }
      return best;
    }

    function reopen(was) {
      if (c.theater) return;
      if (was && was.video && was.video.isConnected) enterTheater(was.video);
      else if (was && !was.video && was.host.isConnected) {
        if (was.host instanceof HTMLIFrameElement) setIframeSuppression(true);
        enterTheater(null, was.host, { explicit: true });
        if (!c.theater) setIframeSuppression(false);
      } else {
        const video = bestCandidate();
        if (video) enterTheater(video);
      }
    }

    function useDock(el, was) {
      hidden = false;
      detachDock();
      chosen = el;
      chosenWidth = 0;
      const live = !!c.theater;
      if (live) attachDock();
      else reopen(was); // attaches on enter
      if (c.theater && !dock) {
        chosen = null;
        showToast(t('toastDockInside'));
        return;
      }
      if (live) { pokeResize(); requestAnimationFrame(pokeResize); }

      const selector = dockSelector(el);
      const domain = currentHostname().replace(/^www\./, '');
      if (selector && domain) {
        const width = dock ? Math.round(dock.width) : undefined;
        updateRules((rules) => [
          { domain, selector, ...(width ? { width } : {}) },
          ...rules.filter((r) => r.domain !== domain),
        ].slice(0, 60));
      }
      if (!dock) showToast(t('toastDockNoVideo'));
      else if (!selector || !domain) showToast(t('toastDockSession'));
    }

    /** Panel: dock the known chat right away, else let the user pick. */
    function startDock(pick) {
      if (window.top !== window) return;
      const known = pick ? null : (findDock() || knownChat());
      if (known) { useDock(known, null); return; }
      const was = c.theater ? { video: c.theater.video, host: c.theater.host } : null;
      startPicker({
        hint: t('pickDockHint'),
        refine: panelAround,
        onPick: (el) => {
          if (!el || isPageLevel(el) || el instanceof HTMLVideoElement) { showToast(t('pickPage')); return false; }
          setTimeout(() => useDock(el, was), 0);
          return true;
        },
        onCancel: () => { if (was) reopen(was); },
      });
    }

    function removeDock() {
      const host = currentHostname();
      chosen = null;
      const wasLive = !!dock;
      detachDock();
      if (wasLive) pokeResize();
      return updateRules((rules) => rules.filter((r) => !globalThis.FFS_domainMatches(r.domain, host)));
    }

    /** Theater key: false when this page has nothing to show or hide. */
    function toggleDock() {
      if (dock) { hidden = true; detachDock(); } else {
        hidden = false;
        if (!attachDock()) {
          const known = knownChat();
          if (!known) return false;
          useDock(known, null);
          return true;
        }
      }
      pokeResize();
      return true;
    }

    /** From every scan: chats load late, and sites replace them. */
    function checkDock() {
      if (!c.theater) return;
      if (dock && dock.el.isConnected) {
        dock.el.classList.add(CLS.dock); // a re-render may have dropped it
        return;
      }
      const had = !!dock;
      detachDock();
      if (attachDock() || had) pokeResize();
    }

    function dockInfo() {
      const rule = dockRule();
      return { live: !!dock, selector: rule ? rule.selector : null };
    }

    window.addEventListener('resize', () => { if (dock) layout(); });

    /** Settings changed: another side, or the rule was removed. */
    function syncDock() {
      if (!dock) return;
      if (!dockRule() && dock.el !== chosen) { detachDock(); pokeResize(); return; }
      layout();
    }

    return {
      attachDock, detachDock, raiseDock, checkDock, syncDock, toggleDock,
      startDock, removeDock, dockInfo, theaterBox,
    };
  };
})();
