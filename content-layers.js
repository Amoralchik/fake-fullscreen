/**
 * Fake Fullscreen — per-site player container rules, layer up/down, "Save for site".
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.layers = (c) => {
    const {
      DEFAULTS,
      currentHostname,
      domainMatches,
      enterTheater,
      exitTheater,
      findPlayerHost,
      getStorageArea,
      isPageLevel,
    } = c;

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
      for (const r of c.settings.siteHosts || []) {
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
      if (!c.theater) return null;
      const { host, video, rule } = c.theater;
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
      if (!c.theater || !c.theater.video) return;
      const { video, host } = c.theater;
      const next = shiftLayer(host, video, dir > 0 ? 1 : -1);
      if (next === host) return;
      exitTheater();
      enterTheater(video, next, { explicit: true });
    }

    /** Panel's "Save for site": persist the live host as this site's rule. */
    async function saveLayerRule() {
      if (!c.theater || !c.theater.video) return null;
      const { video, host } = c.theater;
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
      c.settings.siteHosts = [rule, ...rest];
      c.theater.rule = rule;
      return rule;
    }

    /** Panel's "Use automatic": drop this site's rule, re-detect. */
    async function clearLayerRule() {
      const host = currentHostname();
      const area = await getStorageArea();
      const { siteHosts } = await area.get({ siteHosts: DEFAULTS.siteHosts });
      const rest = (siteHosts || []).filter((r) => !(r && r.kind === 'video' && domainMatches(r.domain, host)));
      await area.set({ siteHosts: rest });
      c.settings.siteHosts = rest;
      if (c.theater && c.theater.video) {
        const v = c.theater.video;
        exitTheater();
        enterTheater(v);
      }
    }

    return { containsDeep, describeEl, hostFromRule, hostRuleFor, parentDeep, theaterInfo, stepLayer, saveLayerRule, clearLayerRule };
  };
})();
