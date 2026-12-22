/**
 * Fake Fullscreen — the element picker ("Select element…" in the control panel).
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.picker = (c) => {
    const {
      CLS,
      enterTheater,
      exitTheater,
      ext,
      extensionActiveHere,
      isPageLevel,
      noopCatch,
      schedulePositionUpdate,
      showToast,
      t,
      videosDeep,
    } = c;

    // `ask`: another module's question (content-dock.js) instead of the
    // usual pick-to-theater — { hint, refine(el), onPick(el), onCancel() }.
    let picker = null; // { ask, outline, label, hint, current, mx, my }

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
        '.ffs-btn, .ffs-dock-handle, .ffs-overlay, .ffs-pick-outline, .ffs-pick-label, .ffs-pick-hint, .ffs-toast'
      ));
    }

    function startPicker(ask = null) {
      if (window.top !== window) return; // the mouse only reaches the top document
      if (!extensionActiveHere()) return;
      if (c.theater) exitTheater(); // start from a clean slate
      if (picker) stopPicker();

      const outline = document.createElement('div');
      outline.className = CLS.pickOutline;
      const label = document.createElement('div');
      label.className = CLS.pickLabel;
      const hint = document.createElement('div');
      hint.className = CLS.pickHint;
      hint.textContent = ask ? ask.hint : t('pickHint');
      const root = document.documentElement || document.body;
      root.appendChild(outline);
      root.appendChild(label);
      root.appendChild(hint);

      picker = { ask, outline, label, hint, current: null, mx: -1, my: -1 };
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
      if (picker.ask) el = picker.ask.refine(el);
      if (picker.current === el) return;
      picker.current = el;
      drawPicker();
    }

    function onPickerReposition() {
      if (!picker || !picker.current) return;
      requestAnimationFrame(drawPicker); // wait for layout, then re-measure
    }

    function onPickerKey(e) {
      if (!picker) return;
      if (picker.ask && picker.current && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        resizePick(e.key === 'ArrowUp');
        return;
      }
      if (e.key !== 'Escape') return;
      onPickerCancel(e);
    }

    /** ↑ the element around the current one, ↓ the one inside, at the cursor. */
    function resizePick(outward) {
      const { current, mx, my } = picker;
      let next = current.parentElement;
      if (!outward) {
        next = document.elementFromPoint(mx, my);
        while (next && next !== current && next.parentElement !== current) next = next.parentElement;
      }
      if (!next || isPageLevel(next)) return;
      picker.current = next;
      drawPicker();
    }

    function onPickerCancel(e) {
      if (!picker) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const { ask } = picker;
      stopPicker();
      if (ask) ask.onCancel();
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
      const { ask } = picker;
      if (ask) {
        if (!ask.onPick(picker.current || ask.refine(el))) return; // refused: keep picking
        stopPicker();
        swallowClicksBriefly();
        return;
      }
      const pick = resolvePick(el);
      if (!pick) {
        showToast(t('pickPage'));
        return; // stay in picking mode
      }
      stopPicker();
      swallowClicksBriefly();
      // Cross-origin embed: the frame inside must stand down while its
      // <iframe> is theatered from out here.
      if (!pick.video && pick.host instanceof HTMLIFrameElement) setIframeSuppression(true);
      enterTheater(pick.video, pick.host, { explicit: !!pick.host });
      if (c.theater && !c.theater.video) {
        showToast(t(pick.host instanceof HTMLIFrameElement ? 'pickIframe' : 'pickVideoless'));
      } else if (!c.theater) {
        setIframeSuppression(false); // enterTheater refused — don't strand frames
        showToast(t('pickFailed'));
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

    const pickerActive = () => !!picker;

    return { startPicker, setIframeSuppression, pickerActive };
  };
})();
