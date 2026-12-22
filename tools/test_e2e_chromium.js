/**
 * End-to-end test in a REAL Chromium browser (Brave / Edge / Chromium)
 * with the unpacked extension loaded. Serves a local page with a
 * YouTube-like custom player (container + <video> + its own control
 * bar, and a fullscreen button that calls
 * document.documentElement.requestFullscreen() — like YouTube does).
 *
 * Run:
 *   npm i playwright-core --no-save
 *   node tools/test_e2e_chromium.js [path-to-browser.exe]
 *   (FFS_HEADED=1 shows the window — keep your mouse off it)
 *
 * Default browser: Brave, then Edge (Google Chrome stable no longer
 * honours --load-extension, so it can't be used here).
 */
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = process.env.FFS_EXT_DIR ? path.resolve(process.env.FFS_EXT_DIR) : path.resolve(__dirname, '..');
const CANDIDATES = [
  process.argv[2],
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
].filter(Boolean);
const exe = CANDIDATES.find((p) => fs.existsSync(p));

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>player</title>
<style>
  body { margin: 0; font: 14px sans-serif; background: #f4f4f4; }
  header { position: sticky; top: 0; height: 56px; background: #fff; z-index: 10; }
  #player { position: relative; width: 640px; height: 360px; margin: 20px; background: #000; }
  #player video { position: absolute; left: 0; top: 0; width: 640px; height: 360px; background: #123; }
  #bar { position: absolute; left: 0; right: 0; bottom: 0; height: 44px; display: flex; gap: 6px;
         align-items: center; background: rgb(0 0 0 / .5); }
  #seek { flex: 1; height: 8px; background: #c00; }
  #cover { position: absolute; left: 20px; top: 500px; width: 300px; height: 100px; }
  #gif { width: 320px; height: 180px; display: block; margin: 20px; }
</style></head><body>
<header>masthead</header>
<div id="outer">
<div id="player">
  <video id="vid"></video>
  <div id="bar">
    <button id="play">play</button>
    <div id="seek" role="slider" aria-label="Seek"></div>
    <button id="fs">fullscreen</button>
  </div>
</div>
<div id="related" style="height:200px">related videos (makes #outer page layout, not player)</div>
</div>
<video id="gif" muted loop></video>
<p style="height:1500px">filler</p>
<script>
  window.clicks = 0; window.seeks = 0;
  document.getElementById('play').onclick = () => { window.clicks++; };
  document.getElementById('seek').onclick = () => { window.seeks++; };
  // YouTube-style: fullscreen the WHOLE DOCUMENT from the player button.
  document.getElementById('fs').onclick = () => {
    document.documentElement.requestFullscreen().then(() => { window.fsResolved = true; })
      .catch((e) => { window.fsError = String(e); });
  };
</script></body></html>`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!exe) { console.error('No Chromium-based browser found; pass its path.'); process.exit(2); }
  console.log('Browser:', exe);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/`;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ffs-e2e-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: exe,
    // Headless (new mode supports extensions): a headed window would sit
    // under the real OS cursor, whose mouse events race the scripted ones.
    headless: process.env.FFS_HEADED !== '1',
    viewport: { width: 1200, height: 800 },
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run',
      ...(process.env.FFS_HEADED === '1' ? [] : ['--headless=new']),
    ],
  });

  try {
    console.log('1. Extension loads in Chromium (MV3 service worker)');
    let sw = ctx.serviceWorkers()[0];
    if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
    check('service worker running', !!sw && /background\.js$/.test(sw.url()), sw && sw.url());

    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url);
    await sleep(600);

    const patched = await page.evaluate(() => !!Element.prototype.__ffsPatched);
    check('MAIN-world patch installed despite no Xray (injected.js)', patched);
    const prevent = await page.evaluate(() => document.documentElement.dataset.ffsPrevent);
    check('content script set data-ffs-prevent="1"', prevent === '1', prevent);

    console.log('2. Floating button: hover-only, hit-tested, idle-hide');
    const btnVisible = () => page.evaluate(() =>
      [...document.querySelectorAll('.ffs-btn')].filter((b) => b.classList.contains('ffs-btn--visible')).length);
    check('no button before hovering', (await btnVisible()) === 0);
    await page.mouse.move(300, 200);
    await sleep(150);
    check('button shows while the cursor is on the video', (await btnVisible()) === 1);
    await page.mouse.move(1100, 700);
    await sleep(150);
    check('button hides when the cursor moves off the video', (await btnVisible()) === 0);
    await page.mouse.move(300, 210);
    await sleep(150);
    check('button back on hover', (await btnVisible()) === 1);
    await sleep(2600);
    check('button fades after the cursor rests', (await btnVisible()) === 0);
    // cursor leaves the document (to browser UI / another split pane)
    await page.mouse.move(310, 220);
    await sleep(120);
    await page.evaluate(() => document.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null })));
    await sleep(120);
    check('button hides when the cursor leaves the page', (await btnVisible()) === 0);
    // occlusion: something painted over the video
    await page.evaluate(() => {
      const d = document.createElement('div');
      d.id = 'modal';
      d.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:600px;background:rgb(255 255 255/.9);z-index:50';
      document.body.appendChild(d);
    });
    await page.mouse.move(320, 230);
    await sleep(150);
    check('no button when a modal covers the video', (await btnVisible()) === 0);
    await page.evaluate(() => document.getElementById('modal').remove());
    // decorative muted+loop clip never gets a button
    await page.evaluate(() => document.getElementById('gif').scrollIntoView({ block: 'center' }));
    const gifBox = await page.locator('#gif').boundingBox();
    await page.mouse.move(gifBox.x + 100, gifBox.y + 80);
    await sleep(150);
    check('no button on a muted looping clip', (await btnVisible()) === 0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(100);

    console.log('3. YouTube-style document fullscreen → theater (no real fullscreen)');
    await page.click('#fs');
    await sleep(400);
    const st = await page.evaluate(() => ({
      host: document.querySelector('.ffs-theater-host')?.id,
      fs: !!document.fullscreenElement,
      resolved: !!window.fsResolved,
      err: window.fsError || null,
      flag: document.documentElement.dataset.ffsTheater,
    }));
    check('player container is the theater host', st.host === 'player', st);
    check('no real fullscreen happened', !st.fs, st);
    check('site saw requestFullscreen() succeed', st.resolved && !st.err, st);

    const box = await page.locator('#player').boundingBox();
    check('player fills the viewport', box && box.width >= 1180 && box.height >= 780, box);

    console.log('4. Player input inside theater');
    await page.click('#play');
    check('control-bar button receives clicks', (await page.evaluate(() => window.clicks)) === 1);
    const seek = await page.locator('#seek').boundingBox();
    await page.mouse.dblclick(seek.x + seek.width / 2, seek.y + seek.height / 2);
    await sleep(150);
    check('double-click on the seek bar does NOT exit theater',
      await page.evaluate(() => !!document.querySelector('.ffs-theater-host')));
    check('seek bar got both clicks', (await page.evaluate(() => window.seeks)) === 2);
    await page.mouse.move(600, 300);
    await sleep(120);
    check('exit icon shows on mouse movement', (await btnVisible()) === 1);
    await sleep(2600);
    check('exit icon fades when the mouse rests', (await btnVisible()) === 0);
    await page.mouse.dblclick(600, 300);
    await sleep(200);
    check('double-click on the picture exits',
      await page.evaluate(() => !document.querySelector('.ffs-theater-host')));

    console.log('5. Fullscreen button toggles; shortcut path via background probe');
    await page.click('#fs');
    await sleep(300);
    await page.click('#fs');
    await sleep(300);
    check('second fullscreen press exits', await page.evaluate(() => !document.querySelector('.ffs-theater-host')));
    await sw.evaluate(() => getActiveTabId().then(beginProbe));
    await sleep(600);
    check('shortcut/popup probe opens the theater',
      await page.evaluate(() => document.querySelector('.ffs-theater-host')?.id === 'player'));
    await page.keyboard.press('Escape');
    await sleep(200);
    check('Esc exits', await page.evaluate(() => !document.querySelector('.ffs-theater-host')));

    console.log('5b. Picture fit: Z key and the panel buttons');
    const fit = () => page.evaluate(() => getComputedStyle(document.getElementById('vid')).objectFit);
    await page.click('#fs');
    await sleep(300);
    check('letterbox by default', (await fit()) === 'contain', await fit());
    await page.keyboard.press('z');
    await sleep(150);
    check('Z → fill (crop) wins over the theater CSS', (await fit()) === 'cover', await fit());
    await page.keyboard.press(']');
    await sleep(100);
    check('] speeds the video up in a real browser',
      (await page.evaluate(() => document.getElementById('vid').playbackRate)) === 1.25);
    await page.keyboard.press('\\');
    await sleep(700);
    const savedPref = await sw.evaluate(async () => (await chrome.storage.sync.get('sitePrefs')).sitePrefs?.[0]);
    check('choice is saved for the site', savedPref?.domain === '127.0.0.1' && savedPref.fit === 'cover', savedPref);
    const fitTab = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const extIdFit = new URL(sw.url()).host;
    const panel = await ctx.newPage();
    await panel.addInitScript((id) => { chrome.tabs.query = async () => [{ id }]; }, fitTab);
    await panel.goto(`chrome-extension://${extIdFit}/popup.html`);
    await sleep(300);
    check('panel shows the saved fit',
      (await panel.getAttribute('[data-fit="cover"]', 'aria-pressed')) === 'true');
    await panel.click('[data-fit="fill"]');
    await panel.close();
    await page.bringToFront();
    await sleep(300);
    check('panel choice applies live to the open theater', (await fit()) === 'fill', await fit());
    await page.keyboard.press('Escape');
    await sleep(200);
    check('exit restores the page\'s own fit', (await fit()) !== 'fill', await fit());
    await sw.evaluate(() => chrome.storage.sync.set({ sitePrefs: [] }));
    await sleep(200);

    console.log('5c. Ambient glow paints the frame behind the letterbox');
    await sw.evaluate(() => chrome.storage.sync.set({ ambient: true }));
    await sleep(200);
    // Give the source-less test video a solid red picture to sample.
    await page.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      const g = c.getContext('2d');
      g.fillStyle = '#f00'; g.fillRect(0, 0, 160, 90);
      window.__redTimer = setInterval(() => { g.fillRect(0, 0, 160, 90); }, 50);
      const v = document.getElementById('vid');
      v.muted = true;
      v.srcObject = c.captureStream(20);
      await v.play();
    });
    await page.click('#fs');
    await sleep(700);
    const amb = await page.evaluate(() => {
      const cv = document.querySelector('.ffs-overlay .ffs-ambient');
      const px = cv ? [...cv.getContext('2d').getImageData(24, 13, 1, 1).data] : null;
      return {
        live: !!cv && cv.classList.contains('ffs-ambient--live'),
        px,
        hostBg: getComputedStyle(document.getElementById('player')).backgroundColor,
      };
    });
    check('ambient canvas is live in the backdrop', amb.live, amb);
    check('it holds the video\'s colors', amb.px && amb.px[0] > 200 && amb.px[1] < 60, amb.px);
    check('the player drops its black so the glow shows', amb.hostBg === 'rgba(0, 0, 0, 0)', amb.hostBg);
    await sw.evaluate(() => chrome.storage.sync.set({ ambient: false }));
    await sleep(300);
    check('turning it off removes the glow live',
      await page.evaluate(() => !document.querySelector('.ffs-ambient')));
    await sw.evaluate(() => chrome.storage.sync.set({ ambient: true }));
    await sleep(300);
    await page.keyboard.press('Escape');
    await sleep(200);
    check('exit removes the glow and restores the player',
      await page.evaluate(() => !document.querySelector('.ffs-ambient') &&
        !document.getElementById('player').hasAttribute('data-ffs-ambient')));
    await sw.evaluate(() => chrome.storage.sync.set({ ambient: false }));
    await page.evaluate(() => {
      clearInterval(window.__redTimer);
      const v = document.getElementById('vid');
      v.pause(); v.srcObject = null;
    });
    await sleep(200);

    console.log('5d. Canvas player: its fullscreen button opens theater mode');
    await page.evaluate(() => {
      const box = document.createElement('div');
      box.id = 'cplayer';
      box.style.cssText = 'position:relative;width:480px;height:270px;margin:20px';
      const cv = document.createElement('canvas');
      cv.width = 480; cv.height = 270;
      cv.style.cssText = 'width:100%;height:100%;display:block;background:#036';
      const fs = document.createElement('button');
      fs.id = 'cfs';
      fs.textContent = 'fs';
      fs.style.cssText = 'position:absolute;right:4px;bottom:4px';
      fs.onclick = () => box.requestFullscreen().then(() => { window.cfsOk = true; });
      box.append(cv, fs);
      document.body.prepend(box);
      window.scrollTo(0, 0);
    });
    await sleep(200);
    await page.click('#cfs');
    await sleep(400);
    const cst = await page.evaluate(() => ({
      host: document.querySelector('.ffs-theater-host')?.id,
      fs: !!document.fullscreenElement,
      ok: !!window.cfsOk,
    }));
    check('canvas player container is theatered', cst.host === 'cplayer', cst);
    check('no real fullscreen for it', !cst.fs && cst.ok, cst);
    await page.click('#cfs');
    await sleep(300);
    check('its fullscreen button exits again', await page.evaluate(() => !document.querySelector('.ffs-theater-host')));
    await sw.evaluate(() => chrome.storage.sync.set({ canvasPlayers: false }));
    await sleep(300);
    await page.click('#cfs');
    await sleep(400);
    check('with canvas players off, it is left alone',
      await page.evaluate(() => !document.querySelector('.ffs-theater-host')));
    await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
    await sw.evaluate(() => chrome.storage.sync.set({ canvasPlayers: true }));
    await page.evaluate(() => document.getElementById('cplayer').remove());
    await sleep(300);

    console.log('6. Per-site player container rules + layer stepping');
    const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const send = (msg) => sw.evaluate(([id, m]) => chrome.tabs.sendMessage(id, m), [tabId, msg]);
    const hostId = () => page.evaluate(() => document.querySelector('.ffs-theater-host')?.id || null);
    const stored = () => sw.evaluate(async () => (await chrome.storage.sync.get('siteHosts')).siteHosts);

    await sw.evaluate(() => chrome.storage.sync.set({
      siteHosts: [{ domain: '127.0.0.1', kind: 'video', selector: '#outer' }],
    }));
    await sleep(300);
    await sw.evaluate(() => getActiveTabId().then(beginProbe));
    await sleep(600);
    check('selector rule picks its container instead of the auto one', (await hostId()) === 'outer', await hostId());
    let info = await send({ type: 'ffs:host-info' });
    check('host-info reports the rule', info && info.rule && info.rule.selector === '#outer', info);
    info = await send({ type: 'ffs:host-step', dir: -1 });
    check('▼ Inner steps to the player container', (await hostId()) === 'player' && info.label.startsWith('div#player'), info);
    info = await send({ type: 'ffs:host-step', dir: -1 });
    check('▼ Inner again reaches the bare video', info && info.label.startsWith('video#vid') && !info.canDown, info);
    info = await send({ type: 'ffs:host-step', dir: 1 });
    check('▲ Outer goes back to the player', (await hostId()) === 'player', info);
    info = await send({ type: 'ffs:host-save' });
    let rules = await stored();
    check('Save for site stores a selector rule first',
      rules[0].domain === '127.0.0.1' && rules[0].selector === '#player' && rules.length === 1, rules);
    check('panel shows the saved rule', info && info.rule && info.rule.selector === '#player', info);
    await page.keyboard.press('Escape');
    await sleep(200);
    // levels rule: +1 from the automatic choice (#player) → #outer
    await sw.evaluate(() => chrome.storage.sync.set({
      siteHosts: [{ domain: '127.0.0.1', kind: 'video', levels: 1 }],
    }));
    await sleep(300);
    await page.click('#fs');
    await sleep(400);
    check('levels rule (+1) applies to the fullscreen redirect too', (await hostId()) === 'outer', await hostId());
    info = await send({ type: 'ffs:host-auto' });
    rules = await stored();
    check('Automatic removes the site rule', rules.length === 0, rules);
    check('…and re-detects the container', (await hostId()) === 'player', await hostId());
    await page.keyboard.press('Escape');
    await sleep(200);
    check('no frame answers host-info without a theater', (await send({ type: 'ffs:host-info' })) == null);

    console.log('7. Control panel loads in Chromium');
    const extId = new URL(sw.url()).host;
    const popup = await ctx.newPage();
    const popupErrors = [];
    popup.on('pageerror', (e) => popupErrors.push(String(e)));
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await sleep(400);
    check('popup renders its switches', await popup.locator('#masterEnabled').count() === 1);
    check('popup has no script errors', popupErrors.length === 0, popupErrors);
    await popup.goto(`chrome-extension://${extId}/options.html`);
    await sleep(400);
    check('options page has no script errors', popupErrors.length === 0, popupErrors);

    console.log('8. Settings backup: export and import');
    const [download] = await Promise.all([popup.waitForEvent('download'), popup.click('#exportSettings')]);
    const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    check('export is a settings backup', exported.app === 'fake-fullscreen' &&
      exported.settings && exported.settings.fitMode === 'contain', exported);
    await popup.setInputFiles('#importFile', {
      name: 'backup.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ settings: { fitMode: 'cover', dimLevel: 0.5, bogus: 1 } })),
    });
    await sleep(400);
    const afterImport = await sw.evaluate(async () => chrome.storage.sync.get(['fitMode', 'dimLevel', 'bogus']));
    check('import stores the valid settings only',
      afterImport.fitMode === 'cover' && afterImport.dimLevel === 0.5 && !('bogus' in afterImport), afterImport);
    check('import note lists what was skipped',
      /Imported 2 settings; skipped bogus/.test(await popup.textContent('#importNote')));
    check('settings form shows the imported fit',
      (await popup.getAttribute('#fitMode [data-fit="cover"]', 'aria-pressed')) === 'true');
    await popup.setInputFiles('#importFile', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('nope') });
    await sleep(300);
    check('a broken file shows an error', /not valid JSON/.test(await popup.textContent('#importError')));
    await sw.evaluate(() => chrome.storage.sync.set({ fitMode: 'contain', dimLevel: 0.78 }));
    check('backup flow had no script errors', popupErrors.length === 0, popupErrors);

    console.log('9. Open settings tab follows outside changes and never undoes them');
    const sget = (k) => sw.evaluate(async (key) => (await chrome.storage.sync.get(key))[key], k);
    await popup.fill('#ruleDomain', 'half-typed');
    await sw.evaluate(() => chrome.storage.sync.set({ fitMode: 'cover', autoSites: ['example.com'] }));
    await sleep(300);
    check('outside change shows up in the open form',
      (await popup.getAttribute('#fitMode [data-fit="cover"]', 'aria-pressed')) === 'true' &&
      /example\.com/.test(await popup.textContent('#autoList')));
    check('a half-typed domain survives it', (await popup.inputValue('#ruleDomain')) === 'half-typed');
    await popup.evaluate(() => {
      document.getElementById('ambient').click();
      document.getElementById('hideNativeControls').click();
      document.getElementById('ambient').click();
    });
    await sleep(400);
    check('a switch flipped here keeps the outside change', (await sget('fitMode')) === 'cover' &&
      JSON.stringify(await sget('autoSites')) === '["example.com"]' && (await sget('hideNativeControls')) === true);
    check('fast double flip ends where it started', !(await sget('ambient')) && !(await popup.isChecked('#ambient')));
    await popup.click('#reset');
    await sleep(300);
    check('reset still resets everything', (await sget('fitMode')) === 'contain' &&
      (await sget('autoSites')).length === 0 && (await sget('hideNativeControls')) === false);

    console.log('10. Panel: a site under a broader Off rule can be turned on');
    await sw.evaluate(() => chrome.storage.sync.set({ siteRules: [{ domain: 'localhost', enabled: false }] }));
    await page.goto(url.replace('127.0.0.1', 'sub.localhost'));
    await sleep(500);
    const preventFlag = () => page.evaluate(() => document.documentElement.dataset.ffsPrevent);
    check('parent rule turns the subdomain off', (await preventFlag()) === '0');
    const subTab = await sw.evaluate(async () => {
      for (const tab of await chrome.tabs.query({})) {
        const i = await chrome.tabs.sendMessage(tab.id, { type: 'ffs:site-info' }).catch(() => null);
        if (i && i.hostname === 'sub.localhost') return tab.id;
      }
      return null;
    });
    // The panel opened as a tab would describe itself: point it at the page.
    await popup.addInitScript((id) => { chrome.tabs.query = async () => [{ id }]; }, subTab);
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await sleep(400);
    check('panel shows it as off', !(await popup.isChecked('#siteEnabled')));
    await popup.evaluate(() => document.getElementById('siteEnabled').click());
    await sleep(400);
    check('switching it on really turns it on', (await preventFlag()) === '1', await sget('siteRules'));
    await popup.evaluate(() => document.getElementById('siteEnabled').click());
    await sleep(400);
    check('switching it off drops the redundant rule',
      (await preventFlag()) === '0' && (await sget('siteRules')).length === 1, await sget('siteRules'));
    await sw.evaluate(() => chrome.storage.sync.set({ siteRules: [] }));
    await popup.close();

    console.log('11. Shift+click: real fullscreen, once');
    await page.bringToFront();
    await sleep(300);
    const modes = () => page.evaluate(() => ({
      real: !!document.fullscreenElement, theater: !!document.querySelector('.ffs-theater-host, .ffs-video--theater'),
    }));
    const leaveReal = async () => { await page.evaluate(() => document.fullscreenElement && document.exitFullscreen()); await sleep(400); };
    await page.click('#fs', { modifiers: ['Shift'] });
    await sleep(700);
    let m = await modes();
    check('Shift+click opens real fullscreen and it stays', m.real && !m.theater, m);
    await leaveReal();
    await page.click('#fs');
    await sleep(400);
    m = await modes();
    check('a normal click right after opens the theater', !m.real && m.theater, m);
    await page.click('#fs', { modifiers: ['Shift'] });
    await sleep(700);
    m = await modes();
    check('Shift+click from the theater swaps it for real fullscreen', m.real && !m.theater, m);
    await leaveReal();

    // Native <video controls>: its button never calls the patched method.
    await page.evaluate(async () => {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      const g = c.getContext('2d');
      setInterval(() => { g.fillStyle = `hsl(${Date.now() % 360} 80% 50%)`; g.fillRect(0, 0, 160, 90); }, 50);
      window.__stream = c.captureStream(20);
      const v = document.createElement('video');
      v.id = 'native'; v.controls = true; v.muted = true;
      v.style.cssText = 'display:block;width:640px;height:360px';
      v.srcObject = window.__stream;
      document.body.prepend(v);
      await v.play();
    });
    await sleep(400);
    const nb = await page.locator('#native').boundingBox();
    const NATIVE_FS = [nb.x + nb.width - 72, nb.y + nb.height - 44]; // Chromium's own button
    await page.mouse.move(...NATIVE_FS);
    await sleep(300);
    await page.keyboard.down('Shift');
    await page.mouse.click(...NATIVE_FS);
    await page.keyboard.up('Shift');
    await sleep(800);
    m = await modes();
    check('Shift+click on a native fullscreen button stays real', m.real && !m.theater, m);
    await leaveReal();
    await sleep(1500);
    await page.mouse.move(NATIVE_FS[0] - 5, NATIVE_FS[1]);
    await page.mouse.click(...NATIVE_FS);
    await sleep(900);
    m = await modes();
    check('without Shift it is rerouted to the theater', !m.real && m.theater, m);
    await page.keyboard.press('Escape');
    await page.evaluate(() => document.getElementById('native').remove());
    await sleep(200);

    console.log('12. The resting cursor hides over a playing picture');
    const cursor = () => page.evaluate(() => getComputedStyle(document.getElementById('vid')).cursor);
    await page.evaluate(async () => {
      const v = document.getElementById('vid');
      v.muted = true; v.srcObject = window.__stream;
      await v.play();
    });
    await page.click('#fs');
    await sleep(300);
    await page.mouse.move(600, 300);
    await sleep(200);
    check('visible while moving', (await cursor()) !== 'none');
    await sleep(2500);
    check('hidden at rest', (await cursor()) === 'none', await cursor());
    await page.evaluate(() => document.getElementById('vid').pause());
    await sleep(200);
    check('back when the video pauses', (await cursor()) !== 'none');
    await page.evaluate(() => document.getElementById('vid').play());
    await sleep(200);
    check('hidden again on play', (await cursor()) === 'none');
    await page.mouse.move(610, 310);
    await sleep(150);
    check('back on movement', (await cursor()) !== 'none');
    const pb = await page.locator('#play').boundingBox();
    await page.mouse.move(pb.x + 5, pb.y + 5);
    await sleep(2500);
    check('stays visible over a control', (await cursor()) !== 'none');
    await page.mouse.move(600, 300);
    await sleep(2500);
    await page.keyboard.press('Escape');
    await sleep(200);
    check('exit gives the cursor back',
      await page.evaluate(() => !document.documentElement.classList.contains('ffs-cursor-idle')));

    check('test page had no script errors', errors.length === 0, errors);
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(2); });
