/**
 * Fake Fullscreen — auto theater, in the page itself and in embeds.
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.auto = (c) => {
    const {
      currentHostname, domainMatches, enterTheater, ext, extensionActiveHere, isDecorative,
      noopCatch, pickerActive, setIframeSuppression,
    } = c;

    /**
     * Auto theater: on a site listed in settings.autoSites, the theater
     * opens by itself when a watchable video starts playing, once per
     * video source: after you exit, the same video doesn't pull you back
     * in, but the next one (YouTube reuses its <video> with a new src) does.
     */
    const autoEntered = new WeakMap(); // video → the src it auto-entered for
    const isTop = window.top === window;
    const MIN_W = 200;
    const MIN_H = 112;

    function autoTheaterHere() {
      const host = currentHostname();
      return !!host && (c.settings.autoSites || []).some((d) => domainMatches(d, host));
    }

    function maybeAutoEnter(video) {
      if (c.theater || pickerActive() || c.iframeTheaterAbove || !extensionActiveHere()) return;
      if (isTop && !autoTheaterHere()) return;
      if (isDecorative(video) || !video.isConnected) return;
      const r = video.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) return;
      const src = video.currentSrc || video.src || '';
      if (autoEntered.get(video) === src) return;
      if (!isTop) { askTopFrame(video, src, r).catch(noopCatch); return; }
      autoEntered.set(video, src);
      enterTheater(video);
    }

    /* ----------------------------------------------------------------
     * Embeds. Only the top frame knows which site this is, and only it
     * can make the <iframe> fill the tab:
     *
     *   1. embed → background → top frame: "may I?" with a random token
     *      (extension messaging, which pages can't forge);
     *   2. on yes, the embed posts the token to the top window. That
     *      message's `source` tells the top frame WHICH iframe it is,
     *      and the token proves it came from our script.
     * -------------------------------------------------------------- */

    let asking = false;

    async function askTopFrame(video, src, r) {
      // The frame must be a player, and audible: muted autoplay in an
      // iframe is mostly ads. Unmuting asks again (volumechange).
      if (asking || video.muted || video.paused) return;
      if (r.width * r.height < 0.45 * window.innerWidth * window.innerHeight) return;
      asking = true;
      try {
        const token = [...crypto.getRandomValues(new Uint32Array(4))].join('-');
        if (await ext.runtime.sendMessage({ type: 'ffs:auto-embed', token })) {
          autoEntered.set(video, src);
          window.top.postMessage({ type: 'ffs:auto-embed', token }, '*');
        }
      } finally { asking = false; }
    }

    let expected = null; // { token, until }

    /** Top frame, step 1. */
    function allowEmbed(token) {
      if (!isTop || c.theater || pickerActive() || !extensionActiveHere() || !autoTheaterHere()) return false;
      if (!expected) window.addEventListener('message', onEmbedMessage, true);
      expected = { token, until: Date.now() + 3000 };
      return true;
    }

    /** Top frame, step 2. */
    function onEmbedMessage(e) {
      if (!expected || !e.data || e.data.type !== 'ffs:auto-embed' || e.data.token !== expected.token) return;
      e.stopImmediatePropagation();
      const late = Date.now() > expected.until;
      expected = null;
      window.removeEventListener('message', onEmbedMessage, true);
      if (late || c.theater || pickerActive()) return;

      // A player may sit a few frames deep: climb to our direct child.
      let win = e.source;
      for (let i = 0; win && win.parent !== window && i < 10; i++) win = win.parent;
      const frame = [...document.querySelectorAll('iframe')].find((f) => f.contentWindow === win);
      if (!frame) return;
      const r = frame.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) return;
      setIframeSuppression(true);
      enterTheater(null, frame, { explicit: true });
      if (!c.theater) setIframeSuppression(false);
    }

    return { maybeAutoEnter, allowEmbed };
  };
})();
