/**
 * Fake Fullscreen — translations helper (_locales/<lang>/messages.json).
 * ================================================================
 * Loaded before content.js and by the popup and settings pages.
 *
 *   FFS_t(key, ...subs)   the message for the browser's language
 *                         (English fallback), $1… filled from subs
 *   FFS_localize(root)    fill [data-i18n] elements and
 *                         data-i18n-title / -aria-label / -placeholder /
 *                         -data-empty attributes under root
 *
 * Messages may carry a tiny markup, rendered as DOM (never innerHTML):
 *   {{Esc}} → <kbd>   `code` → <code>   **bold** → <b>
 * The English text stays in the HTML as-is, so nothing flashes when a
 * message is missing.
 */

'use strict';

(() => {
  if (globalThis.FFS_t) return;
  const ext = globalThis.browser || globalThis.chrome;

  function t(key, ...subs) {
    let msg = '';
    try { msg = ext.i18n.getMessage(key, subs.map(String)); } catch { /* no i18n API */ }
    return msg || '';
  }

  const TOKEN = /\{\{(.+?)\}\}|`(.+?)`|\*\*(.+?)\*\*/g;

  /** Replace el's children with msg, turning the markup into elements. */
  function render(el, msg) {
    const out = [];
    let last = 0;
    for (const m of msg.matchAll(TOKEN)) {
      if (m.index > last) out.push(msg.slice(last, m.index));
      const tag = m[1] !== undefined ? 'kbd' : m[2] !== undefined ? 'code' : 'b';
      const node = document.createElement(tag);
      node.textContent = m[1] ?? m[2] ?? m[3];
      out.push(node);
      last = m.index + m[0].length;
    }
    if (last < msg.length) out.push(msg.slice(last));
    el.replaceChildren(...out);
  }

  const ATTRS = ['title', 'aria-label', 'placeholder', 'data-empty'];

  function localize(root = document) {
    for (const el of root.querySelectorAll('[data-i18n]')) {
      const msg = t(el.dataset.i18n);
      if (msg) render(el, msg);
    }
    for (const attr of ATTRS) {
      for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) {
        const msg = t(el.getAttribute(`data-i18n-${attr}`));
        if (msg) el.setAttribute(attr, msg);
      }
    }
    try {
      const lang = ext.i18n.getUILanguage();
      if (lang && root === document) document.documentElement.lang = lang;
    } catch { /* keep the page's lang */ }
  }

  Object.defineProperty(globalThis, 'FFS_t', { value: t });
  Object.defineProperty(globalThis, 'FFS_localize', { value: localize });
})();
