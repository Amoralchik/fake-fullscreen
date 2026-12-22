/**
 * Unit tests for defaults.js: the shared defaults and the import
 * sanitizer (Settings → Backup). Plain Node, no dependencies.
 *
 * Run:  node tools/test_settings.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'defaults.js'), 'utf8'), ctx);
const { FFS_DEFAULTS: D, FFS_sanitizeSettings: sanitize } = ctx;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); }
}

console.log('1. Defaults');
check('defaults are frozen', Object.isFrozen(D) && Object.isFrozen(D.siteHosts) && Object.isFrozen(D.siteHosts[0]));
check('YouTube container rule ships', D.siteHosts.some((r) => r.domain === 'youtube.com'));
check('a backup of the defaults imports cleanly', (() => {
  const { settings, skipped } = sanitize(JSON.parse(JSON.stringify({ app: 'fake-fullscreen', settings: D })));
  return skipped.length === 0 && JSON.stringify(settings) === JSON.stringify(D);
})());

console.log('2. Sanitizer');
{
  const { settings, skipped } = sanitize({
    masterEnabled: false,
    buttonEnabled: 'yes',          // wrong type
    dimLevel: 5,                   // clamped
    fitMode: 'zoom',               // unknown mode
    evil: '<script>',              // unknown key
    siteRules: [
      { domain: 'example.com', enabled: false },
      { domain: 'bad domain', enabled: true },
      { domain: 'x.org', enabled: 'no' },
      null,
    ],
    siteHosts: [
      { domain: 'vimeo.com', kind: 'video', selector: ' .player ' },
      { domain: 'a.com', kind: 'video', levels: 2 },
      { domain: 'b.com', kind: 'video', levels: 0 },
      { domain: 'c.com', kind: 'image', selector: 'img' },
      { domain: 'd.com', kind: 'video', levels: 1.5 },
    ],
  });
  check('valid boolean kept', settings.masterEnabled === false);
  check('wrong-typed boolean skipped', !('buttonEnabled' in settings) && skipped.includes('buttonEnabled'));
  check('number clamped to range', settings.dimLevel === 0.95, settings.dimLevel);
  check('unknown fit mode skipped', !('fitMode' in settings) && skipped.includes('fitMode'));
  check('unknown key skipped', !('evil' in settings) && skipped.includes('evil'));
  check('only valid site rules kept', JSON.stringify(settings.siteRules) === '[{"domain":"example.com","enabled":false}]', settings.siteRules);
  check('only valid container rules kept, selector trimmed',
    JSON.stringify(settings.siteHosts) ===
    '[{"domain":"vimeo.com","kind":"video","selector":".player"},{"domain":"a.com","kind":"video","levels":2}]',
    settings.siteHosts);
}
check('non-object input is rejected', Object.keys(sanitize([1, 2]).settings).length === 0 && Object.keys(sanitize('x').settings).length === 0);
check('bare settings object (no wrapper) is accepted', sanitize({ fitMode: 'cover' }).settings.fitMode === 'cover');

console.log('2b. Rule lookup: the most specific domain wins');
{
  const best = ctx.FFS_bestRule;
  const broad = { domain: 'google.com', enabled: false };
  const narrow = { domain: 'mail.google.com', enabled: true };
  check('specific after broad', best([broad, narrow], 'mail.google.com') === narrow);
  check('specific before broad', best([narrow, broad], 'mail.google.com') === narrow);
  check('other subdomains get the broad rule', best([narrow, broad], 'docs.google.com') === broad);
  check('look-alike domains do not match', best([broad], 'notgoogle.com') === null);
  check('no rules, malformed rules', best(undefined, 'a.com') === null && best([null, {}], 'a.com') === null);
}

console.log('2c. Per-site fit and speed, docks, theater keys');
{
  const set = ctx.FFS_withSitePref;
  const get = ctx.FFS_sitePref;
  const j = JSON.stringify;
  let p = set([], 'www.a.com', 'fit', 'cover', 'contain');
  check('stored without www.', j(p) === '[{"domain":"a.com","fit":"cover"}]', p);
  p = set(p, 'a.com', 'speed', 1.5, 1);
  check('fit and speed share an entry', p.length === 1 && get(p, 'x.a.com', 'speed') === 1.5 && get(p, 'a.com', 'fit') === 'cover', p);
  const sub = set(p, 'x.a.com', 'speed', 1, 1);
  check('a subdomain can go back to the default', get(sub, 'x.a.com', 'speed') === 1 && get(sub, 'x.a.com', 'fit') === 'cover', sub);
  p = set(set(p, 'a.com', 'speed', 1, 1), 'a.com', 'fit', 'contain', 'contain');
  check('default values leave nothing behind', p.length === 0, p);
  let many = [];
  for (let i = 0; i < 150; i++) many = set(many, `s${i}.com`, 'fit', 'cover', 'contain');
  check('the list is capped, newest kept', many.length === 100 && many[0].domain === 's149.com');

  const { settings: s } = sanitize({
    sitePrefs: [{ domain: 'a.com', fit: 'zoom', speed: 99 }, { domain: 'b.com', fit: 'nope' }],
    siteDocks: [{ domain: 'a.com', selector: ' #chat ', width: 5 }, { domain: 'b.com' }],
    dockSide: 'top',
    theaterKeyMap: { fit: { code: 'KeyX', key: 'X' }, pip: null, slower: { code: 'Escape', key: 'Escape' }, evil: 1 },
  });
  check('site prefs cleaned', j(s.sitePrefs) === '[{"domain":"a.com","speed":16}]', s.sitePrefs);
  check('docks cleaned', j(s.siteDocks) === '[{"domain":"a.com","selector":"#chat","width":200}]' && !('dockSide' in s), s.siteDocks);
  check('keys cleaned', s.theaterKeyMap.fit.key === 'x' && s.theaterKeyMap.pip === null &&
    s.theaterKeyMap.slower.key === '[' && !('evil' in s.theaterKeyMap), s.theaterKeyMap);
}

console.log('3. Translations (_locales)');
{
  const root = path.join(__dirname, '..');
  const load = (loc) => JSON.parse(fs.readFileSync(path.join(root, '_locales', loc, 'messages.json'), 'utf8'));
  const en = load('en');
  const phs = (m) => (m.message.match(/\$[A-Z0-9_]+\$/gi) || []).sort().join();
  for (const loc of fs.readdirSync(path.join(root, '_locales'))) {
    const msgs = load(loc);
    const missing = Object.keys(en).filter((k) => !msgs[k]);
    const extra = Object.keys(msgs).filter((k) => !en[k]);
    const badPh = Object.keys(en).filter((k) => msgs[k] && phs(msgs[k]) !== phs(en[k]));
    check(`${loc}: same keys and placeholders as en`, !missing.length && !extra.length && !badPh.length,
      { missing, extra, badPh });
    check(`${loc}: store description fits 132 chars`, msgs.extDescription.message.length <= 132);
  }
  // Every key the code and pages ask for exists.
  const used = new Set();
  for (const f of ['popup.html', 'options.html']) {
    const html = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([A-Za-z0-9_]+)"/g)) used.add(m[1]);
  }
  for (const f of fs.readdirSync(root).filter((n) => n.endsWith('.js'))) {
    const js = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of js.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)) used.add(m[1]);
    for (const m of js.matchAll(/getMessage\('([A-Za-z0-9_]+)'/g)) used.add(m[1]);
    for (const m of js.matchAll(/'(toast[A-Za-z]+|pop[A-Z][A-Za-z]+|opt[A-Z][A-Za-z]+|layers[1N]|key[A-Z][A-Za-z]+)'/g)) used.add(m[1]);
  }
  const manifest = fs.readFileSync(path.join(root, 'manifest.json'), 'utf8');
  for (const m of manifest.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) used.add(m[1]);
  const unknown = [...used].filter((k) => !en[k]);
  check(`every key used by the code exists (${used.size} used)`, unknown.length === 0, unknown);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
