/**
 * End-to-end test: theater mode inside an infinite, VIRTUALIZED feed
 * (the X/Twitter timeline pattern), in a real Chromium browser with the
 * unpacked extension loaded.
 *
 * The page models what such feeds do:
 *   - every post is an absolutely positioned cell, placed with
 *     transform: translateY(sum of the heights above it);
 *   - a ResizeObserver re-measures cells and re-flows everything below;
 *   - the list keeps the first visible post anchored when heights change;
 *   - a window resize throws the measurement cache away and re-measures;
 *   - posts far outside the viewport are unmounted;
 *   - the player's own fullscreen button calls requestFullscreen() on the
 *     player container.
 * HOSTILE mode adds a feed that scrolls to the top on resize — the
 * "page jumps to the top" symptom. VIEWPORT mode sizes html and body to
 * the viewport like X does (locking <body> there used to clamp the
 * scroll to 0).
 *
 * Run:
 *   npm i playwright-core --no-save
 *   node tools/test_e2e_feed.js [path-to-browser.exe]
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

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>feed</title>
<style>
  body { margin: 0; font: 14px sans-serif; background: #f4f4f4; }
  header { position: sticky; top: 0; height: 53px; background: #fff; z-index: 3; }
  #col { width: 600px; margin: 0 auto; }
  #timeline { position: relative; }
  .cell { position: absolute; left: 0; width: 100%; }
  .post { padding: 12px 16px; border-bottom: 1px solid #ddd; background: #fff; }
  .text { height: 60px; }
  .player { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #000; border-radius: 16px; overflow: hidden; }
  .player video { width: 100%; height: 100%; display: block; background: #123; }
  .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 36px; background: rgb(0 0 0 / .5); }
  .bar button { float: right; }
</style></head><body>
<header>masthead</header>
<div id="col"><div id="timeline"></div></div>
<script>
  const N = 40;
  const heights = new Map();          // measured heights by post id
  const mounted = new Map();          // id -> cell element
  const timeline = document.getElementById('timeline');
  const EST = 180;
  window.HOSTILE = /hostile/.test(location.search);
  // X/Twitter sizes html AND body to the viewport; the feed overflows them.
  if (/viewport/.test(location.search)) {
    document.documentElement.style.height = '100%';
    document.body.style.height = '100%';
  }

  function makeCell(i) {
    const cell = document.createElement('div');
    cell.className = 'cell';
    cell.dataset.id = i;
    const post = document.createElement('div');
    post.className = 'post';
    post.innerHTML = '<div class="text">post #' + i + '</div>' +
      (i % 3 === 0
        ? '<div class="player" id="p' + i + '"><video id="v' + i + '"></video>' +
          '<div class="bar"><button class="fs">fullscreen</button></div></div>'
        : '');
    cell.appendChild(post);
    const fsBtn = post.querySelector('.fs');
    if (fsBtn) fsBtn.onclick = () => post.querySelector('.player').requestFullscreen().catch(() => {});
    ro.observe(cell);
    return cell;
  }
  const offsetOf = (i) => { let y = 0; for (let k = 0; k < i; k++) y += heights.get(k) || EST; return y; };

  function anchor() {
    // first post whose bottom is below the masthead
    for (let i = 0; i < N; i++) {
      const top = offsetOf(i) + timeline.getBoundingClientRect().top + scrollY;
      const h = heights.get(i) || EST;
      if (top + h > scrollY + 53) return { i, at: top - scrollY };
    }
    return null;
  }
  function layout(keep) {
    const a = keep ? anchor() : null;
    let total = 0;
    for (let i = 0; i < N; i++) total += heights.get(i) || EST;
    timeline.style.height = total + 'px';
    const base = timeline.getBoundingClientRect().top + scrollY;
    const lo = scrollY - 800, hi = scrollY + innerHeight + 800;
    for (let i = 0; i < N; i++) {
      const top = base + offsetOf(i);
      const h = heights.get(i) || EST;
      const want = top + h > lo && top < hi;
      let cell = mounted.get(i);
      if (want && !cell) { cell = makeCell(i); mounted.set(i, cell); timeline.appendChild(cell); }
      if (!want && cell) { ro.unobserve(cell); cell.remove(); mounted.delete(i); continue; }
      if (cell) cell.style.transform = 'translateY(' + offsetOf(i) + 'px)';
    }
    if (a) {
      const now = base + offsetOf(a.i) - scrollY;
      if (Math.abs(now - a.at) > 0.5) window.scrollBy(0, now - a.at);
    }
  }
  const ro = new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      const id = +e.target.dataset.id;
      const h = Math.round(e.target.getBoundingClientRect().height);
      if (heights.get(id) !== h) { heights.set(id, h); changed = true; window.remeasures = (window.remeasures || 0) + 1; }
    }
    if (changed) layout(true);
  });
  addEventListener('scroll', () => layout(false), { passive: true });
  addEventListener('resize', () => {
    window.resizes = (window.resizes || 0) + 1;
    heights.clear();               // throw the cache away, re-measure
    for (const c of mounted.values()) { ro.unobserve(c); ro.observe(c); }
    layout(true);
    if (window.HOSTILE) window.scrollTo(0, 0);
  });
  layout(false);
</script></body></html>`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

(async () => {
  if (!exe) { console.error('No Chromium-based browser found; pass its path.'); process.exit(2); }
  console.log('Browser:', exe);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/`;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ffs-feed-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: exe,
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
    let sw = ctx.serviceWorkers()[0];
    if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    // Snapshot of where the post (#p<id>) and its neighbours sit.
    const snap = (id) => page.evaluate((id) => {
      const cell = document.querySelector(`.cell[data-id="${id}"]`);
      const next = document.querySelector(`.cell[data-id="${id + 1}"]`);
      const p = document.getElementById('p' + id);
      return {
        y: Math.round(scrollY),
        cellTop: cell ? Math.round(cell.getBoundingClientRect().top) : null,
        cellH: cell ? Math.round(cell.getBoundingClientRect().height) : null,
        nextTop: next ? Math.round(next.getBoundingClientRect().top) : null,
        playerTop: p ? Math.round(p.getBoundingClientRect().top) : null,
        theater: document.querySelector('.ffs-theater-host')?.id || null,
        connected: !!(p && p.isConnected),
      };
    }, id);

    async function scenario(label, query, enter) {
      console.log(label);
      await page.goto(base + query);
      await sleep(500);
      const ID = 15;
      // Scroll the post into the middle of the screen the way a user would.
      for (let i = 0; i < 12; i++) {
        const t = await page.evaluate((id) => {
          const p = document.getElementById('p' + id);
          return p ? p.getBoundingClientRect().top : null;
        }, ID);
        if (t !== null && t > 150 && t < 400) break;
        await page.mouse.wheel(0, t === null ? 600 : t - 250);
        await sleep(250);
      }
      await sleep(300);
      const before = await snap(ID);
      check('post is on screen before theater', before.playerTop > 100 && before.playerTop < 450, before);

      await enter(ID);
      await sleep(600);
      const during = await snap(ID);
      check('the post\'s player is theatered', during.theater === 'p' + ID, during);
      // The feed may re-measure posts above and shift scrollY to make up
      // for it — what must not move is the post itself.
      check('the post stays where it was behind the theater', near(during.cellTop, before.cellTop), { before, during });
      check('the post keeps its height (no collapse behind the theater)', near(during.cellH, before.cellH), { before, during });
      check('posts below did not move', near(during.nextTop, before.nextTop), { before, during });

      await page.keyboard.press('Escape');
      await sleep(900);
      const after = await snap(ID);
      check('theater closed', !after.theater, after);
      check('the video is back exactly where it was on screen', near(after.playerTop, before.playerTop), { before, after });
      check('feed did not jump to the top', after.y > 1500, after);
      return before;
    }

    const viaButton = async (id) => {
      const box = await page.locator(`#p${id} .fs`).boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const viaShortcut = async (id) => {
      const box = await page.locator(`#p${id}`).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
      await sw.evaluate(() => getActiveTabId().then(beginProbe));
    };

    await scenario('1. Player fullscreen button in a virtualized feed', '', viaButton);
    await scenario('2. Shortcut / popup toggle in a virtualized feed', '', viaShortcut);
    await scenario('3. Feed that scrolls to the top on resize (hostile)', '?hostile', viaButton);
    await scenario('4. X-style page: html and body sized to the viewport', '?viewport', viaButton);

    console.log('5. Re-anchoring never fights the user');
    await page.goto(base);
    await sleep(500);
    await page.mouse.wheel(0, 2200);
    await sleep(400);
    const id = await page.evaluate(() => {
      const ps = [...document.querySelectorAll('.player')];
      const p = ps.find((x) => { const t = x.getBoundingClientRect().top; return t > 100 && t < 500; });
      return p ? +p.id.slice(1) : null;
    });
    check('found an on-screen player', id !== null, id);
    if (id !== null) {
      await viaButton(id);
      await sleep(500);
      await page.keyboard.press('Escape');
      await sleep(20);
      const y0 = await page.evaluate(() => scrollY);
      await page.mouse.wheel(0, 500);
      await sleep(900);
      const y1 = await page.evaluate(() => scrollY);
      check('a scroll right after exit is kept', y1 - y0 > 300, { y0, y1 });
    }

    check('feed page had no script errors', errors.length === 0, errors);
  } finally {
    await ctx.close();
    server.close();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll feed checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
