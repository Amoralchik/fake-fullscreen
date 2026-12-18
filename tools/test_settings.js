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

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
