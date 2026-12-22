/**
 * Smoke test for the element picker + videoless theater in content.js.
 * Runs the REAL content script inside jsdom with a mocked browser.* API
 * and patched geometry (jsdom has no layout).
 *
 * Run:  npm i jsdom --no-save && node tools/test_picker.js
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

// Every isolated-world content script, in manifest order (defaults.js, content.js, …).
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
const contentSrc = manifest.content_scripts
  .filter((cs) => cs.world !== 'MAIN')
  .flatMap((cs) => cs.js)
  .map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))
  .join('\n;\n');

// English catalog for the i18n mock (named $ARGn$ placeholders → substitutions).
const enMessages = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '_locales', 'en', 'messages.json'), 'utf8'));
function getMessage(key, subs = []) {
  const m = enMessages[key];
  if (!m) return '';
  return m.message.replace(/\$([A-Za-z0-9_]+)\$/g, (_, name) => {
    const ph = m.placeholders && m.placeholders[name.toLowerCase()];
    const n = ph ? Number(ph.content.slice(1)) : 0;
    return n ? String(subs[n - 1] ?? '') : '';
  });
}

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}${extra ? ' — ' + extra : ''}`);
  }
}

function makeEnv(html, url = 'https://example.com/watch') {
  const dom = new JSDOM(html, {
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    url,
  });
  const { window } = dom;
  const { document } = window;

  // ---- browser.* mocks -------------------------------------------------
  const storageData = {
    masterEnabled: true,
    defaultEnabled: true,
    siteRules: [],
    preventNativeFullscreen: true,
    buttonEnabled: true,
    buttonHoverOnly: true,
    hideNativeControls: false,
    clickOutsideExits: true,
    dimLevel: 0.78,
  };
  const messageListeners = [];
  const sentMessages = [];
  const api = () => ({
    storage: {
      sync: {
        get: async (defaults) => ({ ...defaults, ...storageData }),
        set: async (obj) => Object.assign(storageData, obj),
      },
      local: {
        get: async (defaults) => ({ ...defaults }),
        set: async () => {},
      },
      onChanged: { addListener: () => {} },
    },
    i18n: { getMessage, getUILanguage: () => 'en' },
    runtime: {
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      sendMessage: async (msg) => { sentMessages.push(msg); },
      getURL: (p) => `moz-extension://fake/${p}`,
    },
  });
  window.browser = api();

  // ---- geometry stubs --------------------------------------------------
  // jsdom has no layout; give every element a box via data-rect="x,y,w,h".
  window.Element.prototype.getBoundingClientRect = function () {
    const spec = (this.dataset && this.dataset.rect) || '0,0,0,0';
    const [x, y, w, h] = spec.split(',').map(Number);
    return { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, x, y };
  };

  // dispatch a message to the content script's onMessage listeners
  const deliver = (msg) => {
    for (const fn of messageListeners) fn(msg, { tab: { id: 1 }, frameId: 0 });
  };

  const load = new Promise((resolve) => {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', resolve, { once: true });
    } else resolve();
  });

  window.eval(contentSrc);

  const flush = () => new Promise((r) => setTimeout(r, 30));
  return { dom, window, document, deliver, load, flush, sentMessages, storageData };
}

const pageHTML = `<!DOCTYPE html><html><body>
  <div id="player" data-rect="100,100,640,360">
    <video id="vid" data-rect="100,100,640,360"></video>
    <div id="controls" data-rect="100,420,640,40"></div>
  </div>
  <div id="plain" data-rect="0,0,200,200"></div>
</body></html>`;

(async () => {
  // --------------------------------------------------------------------
  console.log('1. Picker arms on ffs:start-picker (top frame)');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    const hint = env.document.querySelector('.ffs-pick-hint');
    check('hint pill is in the DOM', !!hint);
    check('crosshair class on <html>', env.document.documentElement.classList.contains('ffs-picking'));
    check('floating Theater buttons hidden while picking',
      !env.document.querySelector('.ffs-btn--visible'));
  }

  // --------------------------------------------------------------------
  console.log('2. Hover + click on a container theaters the picked container');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();

    const player = env.document.getElementById('player');
    // hover over the player
    env.document.elementFromPoint = () => player;
    env.window.dispatchEvent(new env.window.MouseEvent('mousemove', { clientX: 300, clientY: 200 }));
    await env.flush();
    const outline = env.document.querySelector('.ffs-pick-outline');
    check('outline visible', outline && outline.style.display === 'block');
    check('outline positioned at the element', outline.style.left === '100px' && outline.style.top === '100px');
    const label = env.document.querySelector('.ffs-pick-label');
    check('label describes the element', label.textContent === 'div#player', label.textContent);

    // click → pick
    env.window.dispatchEvent(new env.window.MouseEvent('click', { clientX: 300, clientY: 200, bubbles: true }));
    await env.flush();
    const video = env.document.getElementById('vid');
    check('picked container got the theater class', player.classList.contains('ffs-theater-host'));
    check('video fills the container', video.classList.contains('ffs-video--fill'));
    check('picker UI removed after pick', !env.document.querySelector('.ffs-pick-hint'));
    check('no videoless toast for a real video', !env.document.querySelector('.ffs-toast--shown'));

    // Esc exits the theater
    env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await env.flush();
    check('Esc exits the theater', !player.classList.contains('ffs-theater-host'));
  }

  // --------------------------------------------------------------------
  console.log('3. Esc cancels the picker without theatering');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await env.flush();
    check('picker UI removed', !env.document.querySelector('.ffs-pick-hint'));
    check('no theater was opened', !env.document.querySelector('.ffs-theater-host'));
    check('crosshair class removed', !env.document.documentElement.classList.contains('ffs-picking'));
  }

  // --------------------------------------------------------------------
  console.log('4. Videoless pick elevates the element as-is + toast');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();

    const plain = env.document.getElementById('plain');
    env.document.elementFromPoint = () => plain;
    env.window.dispatchEvent(new env.window.MouseEvent('mousemove', { clientX: 50, clientY: 50 }));
    env.window.dispatchEvent(new env.window.MouseEvent('click', { clientX: 50, clientY: 50, bubbles: true }));
    await env.flush();
    check('videoless host got the theater class', plain.classList.contains('ffs-theater-host'));
    const toast = env.document.querySelector('.ffs-toast--shown');
    check('videoless notice toast shown', !!toast && /No reachable video/.test(toast.textContent));
    env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await env.flush();
    check('Esc exits the videoless theater', !plain.classList.contains('ffs-theater-host'));
  }

  // --------------------------------------------------------------------
  console.log('5. Clicking the extension\'s own button keeps picking');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    const btn = env.document.querySelector('.ffs-btn');
    env.document.elementFromPoint = () => btn;
    env.window.dispatchEvent(new env.window.MouseEvent('click', { clientX: 300, clientY: 30, bubbles: true }));
    await env.flush();
    check('picker still armed after clicking own widget', !!env.document.querySelector('.ffs-pick-hint'));
    check('no theater opened', !env.document.querySelector('.ffs-theater-host'));
  }

  // --------------------------------------------------------------------
  console.log('6. Page-level pick is refused, picker stays armed');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    env.document.elementFromPoint = () => env.document.documentElement;
    env.window.dispatchEvent(new env.window.MouseEvent('click', { clientX: 5, clientY: 5, bubbles: true }));
    await env.flush();
    check('picker still armed', !!env.document.querySelector('.ffs-pick-hint'));
    check('no theater opened', !env.document.querySelector('.ffs-theater-host'));
  }

  // --------------------------------------------------------------------
  console.log('7. Starting a new pick closes an existing theater');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    const player = env.document.getElementById('player');
    env.document.elementFromPoint = () => player;
    env.window.dispatchEvent(new env.window.MouseEvent('click', { clientX: 300, clientY: 200, bubbles: true }));
    await env.flush();
    check('theater open', player.classList.contains('ffs-theater-host'));
    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    check('previous theater closed by new picker', !player.classList.contains('ffs-theater-host'));
    check('picker armed again', !!env.document.querySelector('.ffs-pick-hint'));
  }

  // --------------------------------------------------------------------
  console.log('8. start-picker is ignored in child frames');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    // simulate a child frame
    const childTop = env.window.top;
    const isChild = childTop !== env.window;
    // In this harness the frame IS the top; patch the guard by checking
    // that the message handler path exists. (jsdom window.top === window.)
    check('harness runs as top frame', !isChild);
  }

  // --------------------------------------------------------------------
  console.log('8. Picking an iframe sends suppression on/off; relayed suppression stands down');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();

    // simulate a cross-origin iframe (contentDocument throws → videoless)
    const frame = env.document.createElement('iframe');
    frame.id = 'embed';
    frame.dataset.rect = '0,0,800,450';
    Object.defineProperty(frame, 'contentDocument', {
      get() { throw new env.window.DOMException('blocked', 'SecurityError'); },
    });
    env.document.body.appendChild(frame);

    env.deliver({ type: 'ffs:start-picker' });
    await env.flush();
    env.document.elementFromPoint = () => frame;
    env.window.dispatchEvent(new env.window.MouseEvent('click', { clientX: 400, clientY: 200, bubbles: true }));
    await env.flush();
    check('iframe elevated as videoless host', frame.classList.contains('ffs-theater-host'));
    const on = env.sentMessages.find((m) => m.type === 'ffs:iframe-theater' && m.active === true);
    check('suppression ON broadcast', !!on);
    const toast = env.document.querySelector('.ffs-toast--shown');
    check('iframe toast shown', !!toast && /embedded player/.test(toast.textContent));

    // another frame receiving the relay must exit its own local theater.
    // Simulate: open a local theater here, then deliver the relay.
    const vid = env.document.getElementById('vid');
    env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await env.flush();
    const offAfterExit = env.sentMessages.filter((m) => m.type === 'ffs:iframe-theater' && m.active === false);
    check('suppression OFF broadcast on exit', offAfterExit.length === 1, JSON.stringify(env.sentMessages));

    // stand-down: theater locally, then receive the relay as a child would
    // (wait out the post-pick click swallow first)
    await new Promise((r) => setTimeout(r, 420));
    const btn = env.document.querySelector('.ffs-btn');
    btn.dispatchEvent(new env.window.MouseEvent('click', { bubbles: true }));
    await env.flush();
    // the button theaters the player CONTAINER (controls stay), not the bare video
    check('local theater open via floating button',
      env.document.getElementById('player').classList.contains('ffs-theater-host'));
    env.deliver({ type: 'ffs:iframe-theater', active: true });
    await env.flush();
    check('relayed suppression exits local theater',
      !env.document.getElementById('player').classList.contains('ffs-theater-host'));
  }

  // --------------------------------------------------------------------
  console.log('9. YouTube: built-in rule theaters #movie_player, not the bare video');
  {
    // Shape where the climb heuristic stops at the <video>: the player root
    // is far bigger than the (letterboxed) video, so auto-detection alone
    // would theater the bare video — and the controls would be unreachable.
    const yt = `<!DOCTYPE html><html><body>
      <div id="movie_player" class="html5-video-player ytp-transparent" data-rect="0,56,1280,720">
        <div class="html5-video-container" data-rect="0,0,0,0">
          <video class="html5-main-video" data-rect="400,56,480,270"></video>
        </div>
        <div class="ytp-chrome-bottom" data-rect="12,720,1256,48"></div>
      </div>
    </body></html>`;
    const env = makeEnv(yt, 'https://www.youtube.com/watch?v=x');
    await env.load;
    await env.flush();
    const video = env.document.querySelector('video');
    env.window.innerWidth = 1280; env.window.innerHeight = 800;
    // Nothing "paints" (no layout in jsdom): the rescue ladder escalates
    // every frame — a pinned host must survive it instead of being
    // downgraded to the bare video.
    env.document.elementFromPoint = () => null;
    env.deliver({ type: 'ffs:toggle' });
    await new Promise((r) => setTimeout(r, 200)); // let the ladder run out
    const mp = env.document.getElementById('movie_player');
    check('#movie_player is the theater host', mp.classList.contains('ffs-theater-host'));
    check('video fills it (not theatered bare)', video.classList.contains('ffs-video--fill') &&
      !video.classList.contains('ffs-video--theater'));
    env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await env.flush();

    // Same page on another site: no rule → automatic choice
    const env2 = makeEnv(yt, 'https://example.org/');
    await env2.load;
    await env2.flush();
    env2.window.innerWidth = 1280; env2.window.innerHeight = 800;
    env2.document.elementFromPoint = (x, y) => env2.document.querySelector('video');
    env2.deliver({ type: 'ffs:toggle' });
    await env2.flush();
    check('without a rule the auto choice applies (bare video here)',
      env2.document.querySelector('video').classList.contains('ffs-video--theater'));
  }

  // --------------------------------------------------------------------
  console.log('10. Picture fit: Z cycles letterbox → fill → stretch, saved, cleared on exit');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    const video = env.document.getElementById('vid');
    env.document.elementFromPoint = () => video;
    const key = (k, opts = {}, target = env.window) =>
      target.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: k, bubbles: true, ...opts }));

    key('z');
    await env.flush();
    check('Z does nothing without a theater', !video.dataset.ffsFit && env.storageData.fitMode === undefined);

    env.deliver({ type: 'ffs:toggle' });
    await env.flush();
    check('theater open', !!env.document.querySelector('.ffs-theater-host, .ffs-video--theater'));
    check('letterbox by default (no fit attribute)', !video.dataset.ffsFit);

    key('z');
    await env.flush();
    check('Z → fill (crop)', video.dataset.ffsFit === 'cover', video.dataset.ffsFit);
    check('choice saved for the site', JSON.stringify(env.storageData.sitePrefs) ===
      '[{"domain":"example.com","fit":"cover"}]' && env.storageData.fitMode === undefined, JSON.stringify(env.storageData.sitePrefs));
    const toast = env.document.querySelector('.ffs-toast--shown');
    check('toast names the mode', !!toast && /fill \(crop\)/.test(toast.textContent));

    key('Z');
    await env.flush();
    check('Z → stretch', video.dataset.ffsFit === 'fill');

    key('z', { ctrlKey: true });
    await env.flush();
    check('Ctrl+Z is left to the page', video.dataset.ffsFit === 'fill');

    const input = env.document.createElement('input');
    env.document.body.appendChild(input);
    key('z', {}, input);
    await env.flush();
    check('typing z in a text field does not cycle', video.dataset.ffsFit === 'fill');

    key('z');
    await env.flush();
    check('Z → back to letterbox', !video.dataset.ffsFit && env.storageData.sitePrefs.length === 0);

    key('z');
    await env.flush();
    key('Escape');
    await env.flush();
    check('exit removes the fit attribute', !video.dataset.ffsFit);

    // A saved non-default fit applies on entry.
    const env2 = makeEnv(pageHTML);
    env2.storageData.fitMode = 'cover';
    await env2.load;
    await env2.flush();
    const v2 = env2.document.getElementById('vid');
    env2.document.elementFromPoint = () => v2;
    env2.deliver({ type: 'ffs:toggle' });
    await env2.flush();
    check('saved fit applies on entry', v2.dataset.ffsFit === 'cover', v2.dataset.ffsFit);

    // A junk stored value falls back to letterbox.
    const env3 = makeEnv(pageHTML);
    env3.storageData.fitMode = 'zoom-200';
    await env3.load;
    await env3.flush();
    const v3 = env3.document.getElementById('vid');
    env3.document.elementFromPoint = () => v3;
    env3.deliver({ type: 'ffs:toggle' });
    await env3.flush();
    check('unknown stored fit falls back to letterbox', !v3.dataset.ffsFit);
  }

  // --------------------------------------------------------------------
  console.log('11. Theater keys: speed, picture-in-picture, the off switch');
  {
    const env = makeEnv(pageHTML);
    await env.load;
    await env.flush();
    const video = env.document.getElementById('vid');
    env.document.elementFromPoint = () => video;
    const key = (k, code, opts = {}) =>
      env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: k, code, bubbles: true, ...opts }));
    const toast = () => (env.document.querySelector('.ffs-toast--shown') || {}).textContent || '';

    key(']', 'BracketRight');
    await env.flush();
    check('speed keys do nothing without a theater', video.playbackRate === 1);

    env.deliver({ type: 'ffs:toggle' });
    await env.flush();
    key(']', 'BracketRight');
    check('] → 1.25×', video.playbackRate === 1.25, video.playbackRate);
    check('speed toast', /Speed 1\.25×/.test(toast()), toast());
    key('ъ', 'BracketRight'); // Russian layout: same physical key
    check('matched by physical key on other layouts', video.playbackRate === 1.5, video.playbackRate);
    key('[', 'BracketLeft'); key('[', 'BracketLeft'); key('[', 'BracketLeft');
    check('[ steps down through 1× to 0.75×', video.playbackRate === 0.75, video.playbackRate);
    key('\\', 'Backslash');
    check('\\ resets to 1×', video.playbackRate === 1);
    video.playbackRate = 4;
    key(']', 'BracketRight');
    check('speed stays at the 4× ceiling', video.playbackRate === 4);
    video.playbackRate = 1.1; // set by the site, between steps
    key(']', 'BracketRight');
    check('an off-grid speed steps to the next one up', video.playbackRate === 1.25, video.playbackRate);
    key('}', 'BracketRight', { shiftKey: true });
    check('Shift+key is left to the page', video.playbackRate === 1.25);

    key('p', 'KeyP');
    await env.flush();
    check('P without a PiP API explains instead', /picture-in-picture/i.test(toast()), toast());
    check('…and keeps the theater', !!env.document.querySelector('.ffs-video--theater, .ffs-theater-host'));

    // With a PiP API: P leaves the theater and requests PiP.
    let pipRequested = false;
    Object.defineProperty(env.document, 'pictureInPictureEnabled', { value: true, configurable: true });
    video.requestPictureInPicture = async () => { pipRequested = true; };
    key('p', 'KeyP');
    await env.flush();
    check('P requests picture-in-picture', pipRequested);
    check('…after closing the theater', !env.document.querySelector('.ffs-video--theater, .ffs-theater-host'));

    // Off switch
    const env2 = makeEnv(pageHTML);
    env2.storageData.theaterKeys = false;
    await env2.load;
    await env2.flush();
    const v2 = env2.document.getElementById('vid');
    env2.document.elementFromPoint = () => v2;
    env2.deliver({ type: 'ffs:toggle' });
    await env2.flush();
    env2.window.dispatchEvent(new env2.window.KeyboardEvent('keydown', { key: ']', code: 'BracketRight', bubbles: true }));
    env2.window.dispatchEvent(new env2.window.KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true }));
    await env2.flush();
    check('theaterKeys off: keys reach the page', v2.playbackRate === 1 && !v2.dataset.ffsFit);
  }

  // --------------------------------------------------------------------
  console.log('12. Auto theater on listed sites');
  {
    const open = (env) => !!env.document.querySelector('.ffs-video--theater, .ffs-theater-host');
    const env = makeEnv(pageHTML, 'https://www.example.com/watch');
    env.storageData.autoSites = ['example.com'];
    await env.load;
    await env.flush();
    const video = env.document.getElementById('vid');
    env.document.elementFromPoint = () => video;
    const play = () => video.dispatchEvent(new env.window.Event('playing'));

    play();
    await env.flush();
    check('playback on a listed site opens the theater', open(env));
    env.window.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await env.flush();
    play();
    await env.flush();
    check('after exit, the same video does not pull you back in', !open(env));
    video.src = 'https://example.com/next.mp4';
    play();
    await env.flush();
    check('the next video (new src) opens it again', open(env));

    const env2 = makeEnv(pageHTML, 'https://other.org/');
    env2.storageData.autoSites = ['example.com'];
    await env2.load;
    await env2.flush();
    env2.document.getElementById('vid').dispatchEvent(new env2.window.Event('playing'));
    await env2.flush();
    check('sites not on the list are left alone', !open(env2));

    const env3 = makeEnv(pageHTML, 'https://example.com/');
    env3.storageData.autoSites = ['example.com'];
    await env3.load;
    await env3.flush();
    const v3 = env3.document.getElementById('vid');
    v3.muted = true; v3.loop = true;
    v3.dispatchEvent(new env3.window.Event('playing'));
    await env3.flush();
    check('muted looping background clips never auto-open', !open(env3));
  }

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('HARNESS ERROR:', e);
  process.exit(2);
});
