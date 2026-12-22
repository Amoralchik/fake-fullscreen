# Contributing to Fake Fullscreen

Thanks for helping out! Bug reports, site-compatibility reports and pull
requests are all welcome. The extension is plain JavaScript with no
frameworks and no build step, so you can load the repo folder straight into
a browser.

- **Bugs and site issues:** [open an issue](https://github.com/Amoralchik/fake-fullscreen/issues)
  with the site URL, your browser and version, and what you expected.
- **How it works:** [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Project layout

```
fake-fullscreen/
├── manifest.json      # MV3 manifest; loads unpacked in Firefox/Zen AND Chromium
├── popup.html/.js     # toolbar control panel
├── defaults.js        # default settings, shared by every script
├── i18n.js            # translations helper (FFS_t, FFS_localize)
├── _locales/          # messages.json per language (en is the source)
├── content.js         # detection + theater core (runs in every frame)
├── content-toast.js   #   status pill          ┐ split out of content.js;
├── content-layers.js  #   player-layer rules   │ each registers a factory
├── content-feed.js    #   feed hold            │ that content.js calls with
├── content-picker.js  #   element picker       │ its context (loadModule)
├── content-view.js    #   site memory, zoom    │
├── content-dock.js    #   docked chat          │
├── content-auto.js    #   auto theater         ┘
├── content.css        # styles for the button, overlay and theater video
├── injected.js        # MAIN-world patch: requestFullscreen → theater redirect
├── background.js      # shortcut / context-menu routing + cross-frame coordination
├── options.html/.js   # full settings (per-site rules, appearance)
├── ui.css             # shared panel/settings look (tokens, buttons, switches)
├── fonts/             # bundled Archivo + JetBrains Mono (SIL OFL 1.1)
├── icons/             # generated 16/32/48/128 PNGs
├── store/             # store listing copy and screenshots
└── tools/
    ├── build.py               # per-browser store packages → dist/
    ├── gen_icons.py           # regenerates the icons (pure stdlib Python)
    ├── store_screenshots.js   # store screenshots + promo tile from the real extension
    ├── test_settings.js       # defaults + settings-import sanitizer
    ├── test_picker.js         # jsdom unit tests (picker, theater, picture fit)
    ├── test_e2e_chromium.js   # real Brave/Chromium run with the extension loaded
    ├── test_e2e_feed.js       # same, on a virtualized X/Twitter-style feed
    ├── test_e2e_extras.js     # site memory, zoom, docked chat, keys, embeds
    └── test_e2e_firefox.js    # real Zen/Firefox run via web-ext
```

## Loading a development copy

### Chrome, Brave, Edge

1. Open `chrome://extensions` (Brave: `brave://extensions`, Edge:
   `edge://extensions`).
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and pick the repo folder (or `dist/chromium/`
   after `python3 tools/build.py`).

Chrome shows one harmless notice about `background.scripts`, which is the
Firefox half of the shared manifest. The `dist/chromium/` build has a
Chromium-only manifest without it.

### Firefox, Zen

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select the repo's `manifest.json`.

Temporary add-ons are removed when the browser fully restarts. To test in
Private Windows: `about:addons` → *Extensions* → Fake Fullscreen →
**Run in Private Windows → Allow**.

## Where to change things

| Want to change… | Look at |
| --- | --- |
| Colors, type, buttons, switches (panel + settings) | `ui.css`: tokens on `:root`, dark set under `prefers-color-scheme` |
| Control panel layout | `popup.html` (layout styles inline), `popup.js` |
| Settings page layout | `options.html` (layout styles inline), `options.js` |
| Element-picker behavior / look | `startPicker()` / `resolvePick()` in `content-picker.js`, `.ffs-pick-*` in `content.css` |
| Fullscreen-intercept heuristic | `isVideoFullscreen()` in `injected.js` (45% area rule + page-level rule) |
| In-page button / picker / toast look | `.ffs-btn`, `.ffs-pick-*`, `.ffs-toast` in `content.css` (colors hard-coded; pages can't see `ui.css`) |
| Button position offsets | `BTN_MARGIN_PX` in `content.js` |
| Button idle fade / minimum video size | `IDLE_HIDE_MS`, `MIN_W` / `MIN_H`, `isDecorative()` in `content.js` |
| Theater geometry | `video.ffs-video--theater` in `content.css` |
| Ambient glow look | `.ffs-ambient`, `.ffs-overlay--ambient` in `content.css`; `startAmbient()` in `content.js` |
| Picture fit modes / the <kbd>Z</kbd> key | `FIT_MODES`, `applyFit()`, `cycleFit()` in `content.js`; `[data-ffs-fit]` rules in `content.css` |
| Default settings (incl. built-in container rules) | `defaults.js` (shared by content script, panel and settings) |
| Container rules / layer stepping | `hostRuleFor()` / `hostFromRule()` / `stepLayer()` / `selectorFor()` in `content-layers.js` |
| Feed hold / re-anchoring on exit | `holdFeedSlot()` / `releaseFeedSlot()` in `content-feed.js` |
| A new content-script file | add it to `content_scripts` in `manifest.json` (before `content.js`), register on `globalThis.__ffsModules`, `loadModule()` it in `content.js`. Export functions, not variables: values are copied once |
| Keyboard shortcut | `commands` in `manifest.json`, or browser settings UI |
| Shortcut / context-menu routing, badge | `background.js` |
| Icons | edit shapes in `tools/gen_icons.py`, then `python3 tools/gen_icons.py` |

## Design

The toolbar panel, Settings page, in-page button, picker and toasts share
the look of the landing page, [theater.amochi.dev](https://theater.amochi.dev/): paper and ink
with an acid-lime accent (`#c8ec2c`), square edges, 2px ink borders with
hard offset shadows, **Archivo** for display text and **JetBrains Mono** for
labels and buttons. The panel and Settings follow the system light/dark
preference.

The fonts ship inside the extension (`fonts/`, latin subset, SIL Open Font
License; see `fonts/OFL-*.txt`), so the UI makes no network request.
In-page UI (drawn inside websites) can't use the extension's fonts without
extra manifest entries, so it falls back to the system monospace stack.

After a visible UI change, regenerate the store images (needs Brave or Edge):

```sh
npm i playwright-core --no-save
node tools/store_screenshots.js
```

## Translations

Every user-facing string lives in `_locales/<lang>/messages.json`; English
(`en`) is the source and the fallback. Pages mark elements with
`data-i18n="key"` (text) or `data-i18n-title` / `-aria-label` /
`-placeholder` / `-data-empty` (attributes); scripts call `FFS_t('key', …)`.
Messages may use a tiny markup: `{{Esc}}` for a key cap, `` `code` ``, and
`**bold**`. Substitutions are named placeholders (`$ARG1$` → `$1`).

To add a string, add the key to **every** locale (the English text is a fine
stand-in until someone translates it). To add a language, copy `en/` to the
new locale code and translate the `message` values. `tools/test_settings.js`
fails when a locale misses a key, a placeholder doesn't match, a store
description is over 132 characters, or the code uses a key that doesn't
exist. The non-English catalogs were written without a native-speaker
review, so corrections are very welcome.

## Tests

```sh
npm i eslint@9 globals --no-save && npx eslint .   # undefined / unused names
npm i jsdom playwright-core web-ext --no-save
node tools/test_settings.js        # defaults + settings-import sanitizer (no deps)
node tools/test_picker.js          # jsdom unit tests
node tools/test_e2e_chromium.js    # real Brave/Edge/Chromium (headless) with the extension
node tools/test_e2e_feed.js        # theater inside an infinite, virtualized feed (X-style)
node tools/test_e2e_extras.js      # site memory, zoom, docked chat, keys, auto theater in embeds
node tools/test_e2e_firefox.js     # real Zen/Firefox via web-ext run
```

Google Chrome stable ignores `--load-extension`, so the Chromium test uses
Brave or Edge (or any path you pass). `FFS_EXT_DIR=dist/chromium` (or
`dist/firefox`) tests a built package instead of the repo root.

CI (`.github/workflows/test.yml`) runs the unit tests, the three Chromium e2e
tests (on Playwright's own Chromium, against `dist/chromium`) and the AMO
linter on every push to `main` and every pull request. The Firefox e2e test
stays local.

### Manual checklist

- [ ] Control panel: toolbar icon → master switch pauses/resumes everywhere;
      site chip shows the current host and its effective On/Off.
- [ ] YouTube: press <kbd>F</kbd> / click fullscreen → theater opens with the
      seek bar & controls still usable; press <kbd>F</kbd> again → exits
      (never real OS fullscreen).
- [ ] In theater, <kbd>Z</kbd> cycles letterbox → fill (crop) → stretch with
      a toast; the panel's **Picture fit** buttons follow and apply live.
- [ ] <kbd>Shift</kbd>+click the fullscreen button → real fullscreen, also
      from an open theater and on a plain `<video controls>`; the next
      normal click opens theater mode again.
- [ ] In theater, the cursor disappears ~2 s after it rests on a playing
      picture and returns on movement; it stays over controls and on pause.
- [ ] Twitch, Kick, YouTube live: panel → *Dock chat* → chat beside the video,
      usable, resizable, below it in a narrow pane; exit restores the page.
- [ ] Zoom (<kbd>=</kbd>, <kbd>Ctrl</kbd>+scroll, pinch) and
      <kbd>Ctrl</kbd>+drag; click-to-pause still works afterwards.
- [ ] Auto theater on a news site with an embedded player: unmuting it opens
      the embed in theater mode.
- [ ] Redirect off in panel → native fullscreen works normally again.
- [ ] Full-page fullscreen (e.g. a presentation site) is NOT hijacked even
      with a stray video on the page.
- [ ] Page with header/nav overlapping: video still covers everything
      (auto-reparent rescue).
- [ ] Site with several videos: shortcut toggles the biggest/playing one.
- [ ] Embedded iframe player: toggles from within the frame; Esc works.
- [ ] Picker: *Select element…* → hover outlines elements, click theaters
      the picked container with its controls; Esc cancels the picker.
- [ ] Picker on a cross-origin embed (iframe): the whole frame goes
      theater; Esc inside and outside both exit; the embed's own
      fullscreen button toggles the theater; no double-dimming.
- [ ] Picker on an element without video: element is elevated as-is,
      with a notice; Esc exits.
- [ ] Controls: in theater, <kbd>Space</kbd>/arrows drive the player; the
      exit control is just a subtle icon.
- [ ] Floating button OFF in the panel → no buttons at all (exit via
      <kbd>Esc</kbd> / double-click / fullscreen key).
- [ ] Floating button ON: appears only with the cursor on a video, fades
      after ~2 s at rest, and is gone when the cursor leaves the pane /
      window (split view!); no button on GIF-style looping clips.
- [ ] YouTube in theater: drag the seek bar / double-click it, change volume,
      open ⚙ settings and press <kbd>Esc</kbd> (closes the menu, not the
      theater); the theater stays open throughout.
- [ ] YouTube theater uses `#movie_player` (panel's Player layer card says
      so); ▼ Inner to the bare video breaks the controls, ▲ Outer fixes it.
- [ ] Player layer → *Save for site* on another site; reload → theater
      opens on the saved layer; *Automatic* forgets it.
- [ ] Right-click a video → *Fake fullscreen this video* toggles it.
- [ ] Control panel → *Theater mode for this tab's video* toggles.
- [ ] Same checks in Chrome/Brave and Firefox/Zen.
- [ ] Options: add a per-site rule (On/Off) → state updates live on that
      site; darkness slider updates live.
- [ ] Panel + Settings render in Archivo / JetBrains Mono in both light and
      dark system themes, with no network requests in DevTools.

## Packaging

```sh
python3 tools/build.py
```

This writes `dist/firefox/` + `dist/fake-fullscreen-<ver>-firefox.zip` (for
AMO) and `dist/chromium/` + `dist/fake-fullscreen-<ver>-chromium.zip` (for
the Chrome Web Store / Edge Add-ons), each with a manifest tailored to that
store. The repo root itself stays loadable unpacked in both families.

## Releasing

1. Bump `"version"` in `manifest.json` (e.g. `1.6.0`) and merge to `main`.
2. Tag and push:

   ```sh
   git tag v1.6.0 && git push origin v1.6.0
   ```

[`.github/workflows/release.yml`](.github/workflows/release.yml) checks that
the tag matches the manifest version, runs the unit tests, builds both
packages, lints the Firefox one with AMO's rules, and attaches
`fake-fullscreen-<ver>-firefox.zip`, `…-chromium.zip` and `SHA256SUMS.txt`
to the [GitHub release](https://github.com/Amoralchik/fake-fullscreen/releases).
If you create the release (with hand-written notes) before pushing the tag,
the files are added to it; otherwise GitHub generates the notes.

Store listings are separate uploads: the Firefox zip goes to the
[AMO Developer Hub](https://addons.mozilla.org/developers/) (*Upload New
Version*), and the Chromium zip to the
[Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
Listing copy lives in [`store/`](store/). The landing page,
[theater.amochi.dev](https://theater.amochi.dev/), shows the version number too; bump it there
when you ship.
