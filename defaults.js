/**
 * Fake Fullscreen — default settings, the single source of truth.
 * ================================================================
 * Loaded before content.js (manifest content_scripts) and by the
 * popup and settings pages (<script src="defaults.js">). Exposes
 * globalThis.FFS_DEFAULTS and globalThis.FFS_FIT_MODES.
 *
 * Stored in ext.storage.sync (falls back to local). Per-site control
 * is a flat rules list + a default:
 *   - masterEnabled  global kill switch
 *   - defaultEnabled run on sites that have no explicit rule
 *   - siteRules      [{ domain, enabled }] — most specific wins (first match)
 */

'use strict';

(() => {
  const deepFreeze = (o) => {
    for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
    return Object.freeze(o);
  };

  /** Picture fit modes, in the order the Z key cycles them. */
  const FIT_MODES = ['contain', 'cover', 'fill'];

  const DEFAULTS = {
    masterEnabled:     true,   // global kill switch
    defaultEnabled:    true,   // sites with no rule are on/off by default
    siteRules:         [],     // [{ domain: 'example.com', enabled: true }]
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
    buttonEnabled:     true,   // show floating buttons on videos
    buttonHoverOnly:   true,   // only show them near the cursor
    hideNativeControls: false, // strip video.controls while in theater
    clickOutsideExits: true,   // clicking the dark overlay exits
    dimLevel:          0.78,   // backdrop darkness, 0–1
    fitMode:           'contain', // how the picture fills the theater: one of FIT_MODES
  };

  // Content scripts of one extension share an isolated world: a reload of
  // the script (extension update) must not throw on redefinition.
  if (!globalThis.FFS_DEFAULTS) {
    Object.defineProperty(globalThis, 'FFS_DEFAULTS', { value: deepFreeze(DEFAULTS) });
    Object.defineProperty(globalThis, 'FFS_FIT_MODES', { value: deepFreeze(FIT_MODES) });
  }
})();
