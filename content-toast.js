/**
 * Fake Fullscreen — the transient status pill (toasts).
 * Part of the content script, split out of content.js: registers a
 * factory that content.js calls once with its context (see loadModule
 * in content.js). Core state is read live through c.<name> getters.
 */

'use strict';

(() => {
  const modules = (globalThis.__ffsModules = globalThis.__ffsModules || {});

  modules.toast = (c) => {
    const {
      CLS,
    } = c;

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

    return { showToast, hideToast };
  };
})();
