/**
 * Fake Fullscreen — feed hold: keep a post in place in virtualized feeds while its video is theatered.
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.feed = (c) => {
    const {
      parentDeep,
    } = c;

    let feedHold = null;      // keeps the post's slot + scroll while theatered (see holdFeedSlot)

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

    /** Right after a resize pulse: keep putting the post back, if an exit still is. */
    function settleAfterResize() {
      if (reanchorSettle) reanchorSettle();
    }

    return { holdFeedSlot, releaseFeedSlot, keepSlotInPlace, settleAfterResize };
  };
})();
