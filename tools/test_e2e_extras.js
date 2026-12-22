/**
 * End-to-end test, in a real Chromium browser, of what theater mode can
 * do beyond filling the tab: fit and speed remembered per site, zoom and
 * pan, a chat docked beside the video, custom theater keys, and auto
 * theater for videos in cross-origin embeds.
 *
 * Run:
 *   npm i playwright-core --no-save
 *   node tools/test_e2e_extras.js [path-to-browser.exe]
 */
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = process.env.FFS_EXT_DIR ? path.resolve(process.env.FFS_EXT_DIR) : path.resolve(__dirname, '..');
const exe = [
  process.argv[2],
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
].filter(Boolean).find((p) => fs.existsSync(p));

/** window.feed(video): a moving picture, no file needed. */
const FEED = `
  window.feed = async (v) => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    const g = c.getContext('2d');
    setInterval(() => { g.fillStyle = 'hsl(' + (Date.now() / 20 % 360) + ' 80% 50%)'; g.fillRect(0, 0, 320, 180); }, 50);
    v.srcObject = c.captureStream(20);
    await v.play();
  };`;

const WATCH = `<!DOCTYPE html><meta charset="utf-8"><title>watch</title>
<style>
  body { margin: 0; background: #181818; color: #eee; }
  #layout { display: flex; transform: translateZ(0); } /* a stacking context to escape */
  #player { position: relative; width: 640px; height: 360px; background: #000; }
  #player video { position: absolute; width: 640px; height: 360px; }
  #bar { position: absolute; left: 0; right: 0; bottom: 0; height: 30px; display: flex; }
  #side { width: 320px; }
  #chat { width: 320px; height: 420px; display: flex; flex-direction: column; }
  #log { flex: 1; overflow: auto; }
  .line { height: 24px; }
</style>
<div id="layout">
  <div id="player"><video id="vid" muted></video>
    <div id="bar"><button id="play">play</button><button id="fs">fs</button></div></div>
  <div id="side"><div id="chat"><div id="log"></div><input id="say"></div>
    <div id="related" style="height:2000px">related</div></div>
</div>
<script>${FEED}
  window.clicks = 0; window.keys = [];
  document.getElementById('player').addEventListener('click', () => { window.clicks++; });
  document.addEventListener('keydown', (e) => window.keys.push(e.key));
  document.getElementById('fs').onclick = () => document.getElementById('player').requestFullscreen();
  for (let i = 0; i < 40; i++) {
    const d = document.createElement('div'); d.className = 'line'; d.textContent = 'message ' + i;
    document.getElementById('log').append(d);
  }
  feed(document.getElementById('vid'));
</script>`;

const EMBED = `<!DOCTYPE html><meta charset="utf-8"><title>embed</title>
<style>body{margin:0;background:#000} video{width:100vw;height:100vh;display:block}</style>
<video id="vid" muted></video><script>${FEED}</script>`;

const HOSTPAGE = (port) => `<!DOCTYPE html><meta charset="utf-8"><title>host</title>
<body style="margin:0"><h1>article</h1>
<iframe id="other" src="about:blank" width="400" height="200"></iframe>
<iframe id="embed" src="http://localhost:${port}/embed" width="640" height="360" allow="autoplay"></iframe>`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, d = 2) => Math.abs(a - b) <= d;

(async () => {
  if (!exe) { console.error('No Chromium-based browser found; pass its path.'); process.exit(2); }
  console.log('Browser:', exe);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const { port } = server.address();
    res.end(req.url.startsWith('/embed') ? EMBED : req.url.startsWith('/host') ? HOSTPAGE(port) : WATCH);
  }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/`;

  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ffs-e2e-')), {
    executablePath: exe,
    headless: process.env.FFS_HEADED !== '1',
    viewport: { width: 1200, height: 800 },
    args: [
      `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run',
      ...(process.env.FFS_HEADED === '1' ? [] : ['--headless=new']),
    ],
  });

  try {
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 10000 });
    const extId = new URL(sw.url()).host;
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url);
    await sleep(600);

    const set = async (obj) => { await sw.evaluate((o) => chrome.storage.sync.set(o), obj); await sleep(250); };
    const get = (k) => sw.evaluate(async (key) => (await chrome.storage.sync.get(key))[key] ?? [], k);
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const send = (msg) => sw.evaluate(([id, m]) => chrome.tabs.sendMessage(id, m), [tabId, msg]);
    const rect = (sel) => page.evaluate((s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }, sel);
    const open = async () => { await page.click('#fs'); await sleep(350); };
    const close = async () => { await page.keyboard.press('Escape'); await sleep(250); };
    const inTheater = () => page.evaluate(() => document.querySelector('.ffs-theater-host')?.id || null);
    const rate = () => page.evaluate(() => document.getElementById('vid').playbackRate);
    const setRate = (r) => page.evaluate((v) => { document.getElementById('vid').playbackRate = v; }, r);

    console.log('1. Speed remembered per site');
    // 4 s of silence as WAV: a source with a duration, like a normal video.
    await page.evaluate(() => {
      const n = 8000 * 4;
      const b = new DataView(new ArrayBuffer(44 + n));
      const s = (o, text) => [...text].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
      s(0, 'RIFF'); b.setUint32(4, 36 + n, true); s(8, 'WAVEfmt '); b.setUint32(16, 16, true);
      b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, 8000, true); b.setUint32(28, 8000, true);
      b.setUint16(32, 1, true); b.setUint16(34, 8, true); s(36, 'data'); b.setUint32(40, n, true);
      for (let i = 0; i < n; i++) b.setUint8(44 + i, 128);
      window.nextVideo = () => {
        const v = document.getElementById('vid');
        v.srcObject = null;
        v.src = URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
        return v.play();
      };
      return window.nextVideo();
    });
    await open();
    await page.keyboard.press(']');
    await page.keyboard.press(']');
    await sleep(900);
    check('stored for the site', JSON.stringify(await get('sitePrefs')) === '[{"domain":"127.0.0.1","speed":1.5}]', await get('sitePrefs'));
    await close();
    await setRate(1);
    await open();
    check('comes back on the next theater', (await rate()) === 1.5, await rate());
    await page.evaluate(() => window.nextVideo());
    await sleep(300);
    check('and for the next video in the same player', (await rate()) === 1.5, await rate());
    await page.keyboard.press('\\');
    await sleep(900);
    check('back to 1× forgets it', (await get('sitePrefs')).length === 0, await get('sitePrefs'));
    await close();
    await set({ rememberSite: false });
    await open();
    await page.keyboard.press(']');
    await page.keyboard.press('z');
    await sleep(900);
    check('memory off: fit is global, speed not saved',
      (await get('sitePrefs')).length === 0 && (await get('fitMode')) === 'cover');
    await page.keyboard.press('\\');
    await close();
    await set({ rememberSite: true, fitMode: 'contain' });
    await page.evaluate(() => { const v = document.getElementById('vid'); v.removeAttribute('src'); return window.feed(v); });

    console.log('2. Zoom and pan');
    await open();
    const plain = await rect('#vid');
    for (let i = 0; i < 4; i++) await page.keyboard.press('=');
    await sleep(100);
    let r = await rect('#vid');
    check('= zooms in around the center', near(r.w, plain.w * 1.2) && near(r.x + r.w / 2, plain.x + plain.w / 2), r);
    check('the player itself keeps its size', near((await rect('#player')).w, 1200));
    await page.keyboard.press('Shift+ArrowRight');
    const panned = await rect('#vid');
    check('Shift+arrow moves the picture', panned.x < r.x - 10, panned);
    const clicks = await page.evaluate(() => window.clicks);
    await page.keyboard.down('Control');
    await page.mouse.move(200, 300);
    await page.mouse.down();
    await page.mouse.move(1100, 300, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Control');
    await sleep(50);
    r = await rect('#vid');
    check('Ctrl+drag moves it, never past its edge', near(r.x, 0), r);
    check('the player does not see that click', (await page.evaluate(() => window.clicks)) === clicks);
    await page.mouse.click(600, 300);
    check('but gets the next one', (await page.evaluate(() => window.clicks)) === clicks + 1);
    await page.keyboard.press('0');
    r = await rect('#vid');
    check('0 resets', near(r.w, plain.w) && near(r.x, plain.x), r);
    await page.evaluate(() => { window.keys = []; });
    await page.keyboard.press('0');
    check('unzoomed, 0 belongs to the page', (await page.evaluate(() => window.keys.join())) === '0');
    await page.mouse.move(300, 200);
    await page.keyboard.down('Control');
    for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, -100); await sleep(40); }
    await page.keyboard.up('Control');
    r = await rect('#vid');
    const at = (300 - r.x) / r.w;
    check('Ctrl+wheel zooms at the cursor', r.w > plain.w * 1.3 && Math.abs(at - 0.25) < 0.01, { r, at });
    check('and not the browser page', near(await page.evaluate(() => window.innerWidth), 1200));
    await close();
    check('exit leaves nothing behind', await page.evaluate(() => {
      const v = document.getElementById('vid');
      return !v.hasAttribute('style') && !v.dataset.ffsZoom && v.getBoundingClientRect().width === 640;
    }));

    console.log('3. Chat docked beside the video');
    const before = await rect('#chat');
    const label = () => page.textContent('.ffs-pick-label');
    await open();
    await send({ type: 'ffs:dock-start' });
    await sleep(300);
    check('unknown site: the picker opens', await page.evaluate(() => document.documentElement.classList.contains('ffs-picking')));
    await page.mouse.move(800, 100);
    await sleep(100);
    check('a chat line grows to the whole chat', (await label()).startsWith('div#chat'), await label());
    await page.keyboard.press('ArrowUp');
    check('↑ selects the element around it', (await label()).startsWith('div#side'), await label());
    await page.keyboard.press('ArrowDown');
    check('↓ goes back in', (await label()).startsWith('div#chat'), await label());
    await page.mouse.click(800, 100);
    await sleep(700);
    const player = await rect('#player');
    let chat = await rect('#chat');
    check('theater reopens beside the chat', (await inTheater()) === 'player' && near(player.w, 880) && near(chat.x, 880) &&
      near(chat.w, 320) && near(chat.h, 800), { player, chat });
    check('the chat is really on top', await page.evaluate(() => {
      const el = document.elementFromPoint(1000, 400);
      return !!el && document.getElementById('chat').contains(el);
    }));
    check('it keeps its colors', await page.evaluate(() => {
      const s = getComputedStyle(document.getElementById('chat'));
      return s.backgroundColor === 'rgb(24, 24, 24)' && s.color === 'rgb(238, 238, 238)';
    }));
    const stored = (await get('siteDocks'))[0];
    check('remembered for the site', stored && stored.selector === '#chat' && stored.domain === '127.0.0.1', stored);
    await page.click('#say');
    await page.keyboard.type('zp]0 hi');
    check('typing in the chat is just typing', (await page.inputValue('#say')) === 'zp]0 hi' && (await inTheater()) === 'player');

    await page.mouse.move(880, 400);
    await page.mouse.down();
    await page.mouse.move(780, 400, { steps: 4 });
    await page.mouse.up();
    await sleep(700);
    chat = await rect('#chat');
    check('dragging the edge resizes both', near(chat.w, 420) && near((await rect('#player')).w, 780), chat);
    check('the width is saved', near((await get('siteDocks'))[0].width, 420), await get('siteDocks'));
    await set({ dockSide: 'left' });
    check('left side, live', near((await rect('#chat')).x, 0) && near((await rect('#player')).x, 420));
    await set({ dockSide: 'right' });
    await page.setViewportSize({ width: 500, height: 800 });
    await sleep(300);
    chat = await rect('#chat');
    const top = await rect('#player');
    check('a narrow tab stacks them', near(top.w, 500) && near(chat.w, 500) && near(chat.y, top.h) && near(chat.y + chat.h, 800), { top, chat });
    await page.setViewportSize({ width: 1200, height: 800 });
    await sleep(300);

    await page.mouse.click(300, 300);
    await set({ theaterKeyMap: { dock: { code: 'KeyC', key: 'c' } } });
    await page.keyboard.press('c');
    await sleep(200);
    check('its key hides the chat', near((await rect('#player')).w, 1200));
    await page.keyboard.press('c');
    await sleep(200);
    check('and shows it again', near((await rect('#player')).w, 780));
    await close();
    const after = await rect('#chat');
    check('exit puts the chat back', JSON.stringify(after) === JSON.stringify(before) && await page.evaluate(() => {
      const el = document.getElementById('chat');
      return !el.hasAttribute('popover') && !el.classList.contains('ffs-dock') &&
        !document.querySelector('.ffs-dock-handle') && !/--ffs/.test(document.documentElement.getAttribute('style') || '');
    }), { before, after });
    await page.reload();
    await sleep(600);
    await page.evaluate(() => { const el = document.getElementById('chat'); el.remove(); window.lateChat = el; });
    await open();
    check('no chat on the page: full width', near((await rect('#player')).w, 1200));
    await page.evaluate(() => document.getElementById('side').prepend(window.lateChat));
    await sleep(500);
    check('a chat that loads late docks itself', near((await rect('#player')).w, 780), await rect('#player'));
    const undocked = await send({ type: 'ffs:dock-remove' });
    check('undock removes it, live and for good',
      near((await rect('#player')).w, 1200) && !undocked.live && (await get('siteDocks')).length === 0, undocked);
    await close();

    console.log('4. Settings page: keys, remembered sites, docks');
    await set({ sitePrefs: [{ domain: 'a.com', fit: 'cover', speed: 1.5 }], siteDocks: [{ domain: 'b.com', selector: '#chat' }] });
    const opts = await ctx.newPage();
    const optErrors = [];
    opts.on('pageerror', (e) => optErrors.push(String(e)));
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await sleep(300);
    check('stored sites are listed', /a\.com.*1\.5×/.test(await opts.textContent('#prefList')) && /b\.com.*#chat/.test(await opts.textContent('#dockList')));
    if (process.env.FFS_SHOTS) await opts.screenshot({ path: path.join(process.env.FFS_SHOTS, 'options.png'), fullPage: true });
    await opts.click('#prefList .remove');
    await opts.click('#dockList .remove');
    await opts.click('[data-action="fit"]');
    await opts.keyboard.press(']');
    check('a taken key is refused', /already used/.test(await opts.textContent('#theaterKeyError')), await opts.textContent('#theaterKeyError'));
    await opts.keyboard.press('x');
    await sleep(200);
    check('a new key is shown', (await opts.textContent('[data-action="fit"]')) === 'X');
    await opts.click('[data-action="pip"]');
    await opts.keyboard.press('Backspace');
    await opts.click('[data-action="faster"]');
    await opts.keyboard.press('Escape');
    await sleep(300);
    const map = await get('theaterKeyMap');
    check('keys are stored', map.fit.code === 'KeyX' && map.pip === null && map.faster.key === ']', map);
    check('removals are stored', (await get('sitePrefs')).length === 0 && (await get('siteDocks')).length === 0);
    check('settings page had no script errors', optErrors.length === 0, optErrors);
    await opts.close();

    // The panel, pointed at the test page.
    const panel = await ctx.newPage();
    await panel.addInitScript((id) => { chrome.tabs.query = async () => [{ id }]; window.close = () => {}; }, tabId);
    await panel.setViewportSize({ width: 312, height: 760 });
    await panel.goto(`chrome-extension://${extId}/popup.html`);
    await sleep(400);
    await panel.click('[data-fit="cover"]');
    await sleep(300);
    check('panel fit is saved for the site', JSON.stringify(await get('sitePrefs')) === '[{"domain":"127.0.0.1","fit":"cover"}]', await get('sitePrefs'));
    await panel.click('[data-fit="contain"]');
    if (process.env.FFS_SHOTS) await panel.screenshot({ path: path.join(process.env.FFS_SHOTS, 'panel.png'), fullPage: true });
    await panel.close();

    await page.bringToFront();
    await open();
    const fit = () => page.evaluate(() => getComputedStyle(document.getElementById('vid')).objectFit);
    await page.evaluate(() => { window.keys = []; });
    await page.keyboard.press('z');
    await page.keyboard.press('p');
    check('the old and the emptied key go to the page',
      (await fit()) === 'contain' && (await page.evaluate(() => window.keys.join())) === 'z,p' && (await inTheater()) === 'player');
    await page.keyboard.press('x');
    check('the new key works', (await fit()) === 'cover');
    await close();

    console.log('5. Auto theater for an embed');
    const theFrame = () => page.frames().find((f) => f.url().includes('/embed'));
    // A click is the user gesture that allows sound.
    const playAloud = async () => {
      await theFrame().click('#vid');
      await theFrame().evaluate(async () => {
        const v = document.getElementById('vid');
        v.muted = false;
        if (!v.srcObject) await window.feed(v);
        else await v.play();
      });
      await sleep(600);
    };
    await page.goto(`${url}host`);
    await sleep(700);
    await playAloud();
    check('a site not on the list is left alone', (await inTheater()) === null);
    await set({ autoSites: ['127.0.0.1'] });
    await page.reload();
    await sleep(700);
    await theFrame().evaluate(() => window.feed(document.getElementById('vid')));
    await sleep(500);
    check('muted autoplay in an embed does not trigger it', (await inTheater()) === null);
    await page.evaluate(() => {
      for (const token of ['x', '', undefined]) window.postMessage({ type: 'ffs:auto-embed', token }, '*');
    });
    await theFrame().evaluate(() => window.top.postMessage({ type: 'ffs:auto-embed', token: 'x' }, '*'));
    await sleep(200);
    check('a page cannot fake the request', (await inTheater()) === null);
    await playAloud();
    check('with sound, the right <iframe> fills the tab', (await inTheater()) === 'embed' && near((await rect('#embed')).w, 1200), await inTheater());
    await page.keyboard.press('Escape');
    await sleep(400);
    check('Esc inside the embed exits', (await inTheater()) === null);
    await theFrame().evaluate(async () => { const v = document.getElementById('vid'); v.pause(); await v.play(); });
    await sleep(500);
    check('the same video does not pull you back in', (await inTheater()) === null);

    check('pages had no script errors', errors.length === 0, errors);
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(2); });
