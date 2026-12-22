# How Fake Fullscreen works

A tour of the internals for contributors and the curious. For everyday use,
see the [README](../README.md).

## What theater mode does to the page

The theatered element becomes
`position: fixed; inset: 0 0 auto auto; width:100vw; height:100vh;
z-index:2147483647` (a bare video is letterboxed with `object-fit: contain`,
never stretched unless you ask). The page behind dims to black, scrolling is locked (with
scrollbar-width compensation so nothing jumps), and your original inline
styles are restored on exit.

On enter and exit the extension also pulses a synthetic window `resize`.
Sites that cache their player layout in inline pixel styles (YouTube pins
its control-bar width and the video's size and offset that way) re-measure
for the fullscreen view, so the control bar spans the whole screen and the
video sits dead-center. They re-measure again for your page on exit.

Theater mode elevates the whole *player container*, not just the bare
`<video>`, so custom player UIs (YouTube's seek bar, Vimeo's controls, …)
stay visible and clickable. For bare videos, native controls are kept on by
default. The *Hide native controls* option can strip them, and a guard keeps
them stripped even if the site re-adds the attribute. The player is focused
on entry so its keyboard shortcuts work. Double-clicking the player's own
controls never exits; only a double-click on the picture does. <kbd>Esc</kbd>
closes an open player menu before it closes the theater.

**Picture fit.** The `fitMode` setting (`contain` | `cover` | `fill`) is
written to the theatered video as `data-ffs-fit`, and `content.css` maps it to
`object-fit`; the attribute selector out-ranks the base theater rule, so it
wins over that rule's `!important`. Letterbox is the default and needs no
attribute. <kbd>Z</kbd> (plain, not while typing in a field) cycles the
modes, shows a toast and saves the choice for the site (see *Site memory*).
Changes from the panel or settings page reach an open theater live through
`storage.onChanged`. Videoless theaters (picked iframes) have no picture to
fit, so <kbd>Z</kbd> is left to the page there.

**Site memory.** With `rememberSite` on, fit and speed chosen in theater are
kept in `sitePrefs` (`[{ domain, fit?, speed? }]`, newest first, at most 100
because one synced item holds 8 KB). `fitMode` is the default for the other
sites. A value the site would get anyway is not stored. Speed is applied on
enter and for each new source, never to live streams. The panel's fit buttons
ask the frame with the live theater to apply the choice, so in an embed it is
remembered for the embed's own site.

**Zoom and pan** (`content-view.js`). The video gets the individual CSS
properties `scale` and `translate`, so a site's own `transform` is untouched.
A container host clips the overflow; a bare video clips itself with
`clip-path`. The wheel listener is non-passive, so it exists only while a
theater is open. Zoom ends with the theater.

**Theater keys.** While a theater is live, the unmodified keys in
`theaterKeyMap` (action → `{ code, key }` or `null`) are handled in a capture
listener: first by `e.code`, so they sit on the same physical keys on any
layout, then by the printed character, and never while focus is in a text
field. Keys with nothing to do (reset without a zoom, chat without a chat) are
left to the page. Speed steps through 0.25×–4×. <kbd>P</kbd> closes the
theater before `requestPictureInPicture()`; Firefox has no page PiP API, so
there it shows a hint instead. The *Theater keys* setting turns them all off.

**Ambient glow.** With the *Ambient glow* setting, the current frame is drawn
every ~120 ms (only when it changed) into a 48×27 canvas inside the backdrop,
which CSS blurs, dims and vignettes. The theater host and video drop their
black background so the glow shows in the letterbox bars, and the backdrop
turns fully black underneath. Cross-origin video only taints the canvas,
which is never read back; DRM video draws black, so the bars stay plain.

**Idle cursor.** After about 2 s at rest over a playing theater picture, the
cursor is hidden (`ffs-cursor-idle` on `<html>`) until it moves. It stays
visible on paused videos, over controls and open menus, and in videoless
theaters, where a canvas game may need it.

## The moving parts

1. **Fullscreen interception.** `injected.js` is declared as a
   `"world": "MAIN"` content script (Chrome 111+, Firefox 128+), so it
   patches `Element.prototype.requestFullscreen` *in the page's own JS
   world* at `document_start`, before page scripts run, and page CSP
   (YouTube, …) can't block it. One code path covers every browser. When
   `data-ffs-prevent="1"` is set and the request is a video fullscreen, the
   call is swallowed and a bubbling `ffs:request-theater` event is
   dispatched instead; `content.js` toggles theater mode.

   A request counts as a video fullscreen when the target is a video or a
   container that is *mostly* video (≥45% of its area); that target is
   theatered as-is, controls included. It also counts when the target is
   the whole page (`<html>`, `<body>`, an app shell) **and** the user's
   click or key landed in a player, or the main video is playing or has
   been played. Then the best video's player container is theatered.
   Full-page fullscreen of a slideshow with a stray unplayed video is left
   alone. Canvas players (WebGL video, cloud gaming, web games) count too
   when `data-ffs-canvas="1"` (the *Redirect canvas players too* setting):
   a `<canvas>`, or a container it covers ≥45%, is theatered as-is in
   videoless mode, and a bare canvas is letterboxed with `object-fit`.
   While a theater is live (`data-ffs-theater="1"`), the next
   fullscreen press exits. A `fullscreenchange` listener catches anything
   the patch misses and reroutes it.

   <kbd>Shift</kbd> held on the click that asks for fullscreen lets the real
   one through, once. `injected.js` first dispatches `ffs:real-fullscreen`,
   so `content.js` closes any open theater and its `fullscreenchange` safety
   net stands aside. Native `<video controls>` buttons never call the patched
   method, so the safety net also checks for a Shift gesture itself.

2. **Detection.** Each frame scans for `<video>` elements *recursively
   through open Shadow DOM roots*, then keeps watching with a
   `MutationObserver` (SPA navigations, lazy-loaded players) plus a cheap
   periodic sweep. Videos inside iframes get their own content-script
   instance (`all_frames: true`).

3. **One toggle per tab.** Pressing the shortcut makes `background.js` run a
   tiny probe round-trip: every frame privately reports its best candidate
   (visible area × playing/hover bonuses). The background page then sends a
   *targeted* `{frameId}` toggle, so exactly one video flips even when a
   page and an embed both contain players. A frame whose theater is already
   active always wins, which guarantees clean off-toggles.

4. **Self-healing rescue ladder.** After activation, the script samples the
   theater host with `elementFromPoint()` every frame and escalates if it is
   buried (ancestor stacking contexts, fixed-containing-block traps):
   ① popover **top layer** (`showPopover()` escapes all stacking contexts
   *without* moving the element, so site CSS and JS keep working),
   ② re-parent to `<html>`, ③ downgrade to a bare-`<video>` theater,
   ④ clean abort. It also verifies the video itself isn't collapsed
   (black-host check).

5. **Player layer rules.** Per-site rules choose which element is elevated.
   A rule is stored as a CSS selector (e.g. `#movie_player`) when the
   element has a stable one, otherwise as a ±N layer offset from the
   automatic choice. Rules apply per site (subdomains included) and per
   content type (*Video* today). They beat the automatic choice on every
   entry path (button, shortcut, fullscreen redirect, right-click) and are
   never downgraded by the rescue ladder. YouTube and youtube-nocookie ship
   with a built-in `#movie_player` rule.

6. **Context menu.** Right-click → *Fake fullscreen this video* is routed by
   `background.js` to the exact frame the menu opened in, which resolves the
   video under the cursor (custom players' overlay layers included).

7. **Cross-frame Escape.** If the focused frame has no local theater,
   <kbd>Esc</kbd> is forwarded through the background page so a theater
   inside another frame still closes.

8. **Element picker.** *Select element…* in the popup asks the top frame to
   arm a crosshair picker (hover outline, click to confirm; the site never
   sees the picker's clicks). The picked element is authoritative:

   - video inside → container theater;
   - same-origin `<iframe>` → its video, inside the elevated frame;
   - a transparent overlay over a video → that video's usual container;
   - cross-origin iframe or closed shadow root → the element is elevated
     *without* a video ("videoless" mode). <kbd>Esc</kbd>, double-click or
     an overlay click still exit, and the rescue ladder only verifies
     painting, never downgrades.

   While a frame's `<iframe>` is theatered from the parent, `background.js`
   fans a suppression flag out to every frame so embeds stand down instead
   of opening a competing theater, and their <kbd>Esc</kbd> and fullscreen
   presses are forwarded as exit requests.

9. **Floating button.** It appears only while the cursor is actually on a
   video (something painted over the video, such as a menu or modal, hides
   it), fades after about 2 s of the mouse resting, and disappears the
   moment the cursor leaves the page, window or split-view pane. Muted
   looping clips (GIF-style backgrounds) and small videos never get one.

10. **Feed hold.** Infinite feeds (X/Twitter, Reddit, Facebook, …) are
    virtualized lists: each post is measured, the posts below are placed
    from those heights, and posts far off screen are unmounted. Lifting a
    player out of the flow would collapse its post, re-flow the list, and
    (with the synthetic resize) make the feed re-measure, sometimes all
    the way back to the top, so the player got unmounted mid-theater or
    came back somewhere else. While a theater is live the extension
    therefore:

    - locks scrolling on `<html>` only. `<body>` is locked only when it
      is the page's own scroller. X sizes html and body to the
      viewport, so hiding body's overflow there shrank the document to
      one screen and clamped the scroll to the top;
    - freezes the slot the player left (its parent keeps its exact box via
      an inline `min-width`/`min-height`, restored on exit);
    - keeps that slot where it was on screen. On every scroll (a capture
      listener that runs before the feed's own handlers), every frame,
      and right after each resize pulse, any drift is scrolled back on
      the innermost scroller. The feed's own scroll compensation is
      left alone because it keeps the post in place anyway;
    - on exit, scrolls the player back to exactly where it was on screen,
      re-checking for about 0.7 s while the feed re-renders, and stops
      the moment you wheel, touch, click or press a key.

11. **Auto theater.** On a site in `autoSites` (subdomains included), each
    tracked video's `playing` event opens the theater, in the top frame
    only (an embed can't tell which site it is on) and never for muted
    looping clips or small videos. It fires once per video *source*:
    after you exit, the same video stays out, but the next one (YouTube
    reuses its `<video>` with a new `src`) comes back in.

    A video in an embed asks the top frame, which alone knows the site and
    can make the `<iframe>` fill the tab. The embed sends a random token
    through the background page; if the top frame agrees, the embed posts
    that token to the top window. The message's `source` identifies the
    `<iframe>`, and the token proves it came from the extension, so a page
    or an ad can't trigger it. Embeds must play with sound, since muted
    autoplay in a frame is mostly ads.

12. **Docked chat** (`content-dock.js`). The tab is split in two boxes, set as
    `--ffs-box-*` and `--ffs-dock-*` variables on `<html>`: one for the
    theater host, one for the docked element. That element becomes a manual
    popover, which lifts it above everything without moving it in the DOM
    (moving would reload a chat `<iframe>`). Its text and background colors
    are copied first, because the popover defaults would replace them. Below
    640 px, or in a portrait-shaped tab, the chat goes under the video.
    The choice is stored per site as a selector in `siteDocks`, and looked for
    again on every scan, since chats load late. *Dock chat* knows Twitch, Kick
    and YouTube (`KNOWN_CHATS`); elsewhere the element picker opens and grows
    the element under the cursor to its panel.

## Settings storage

Settings live in `storage.sync` (Firefox Sync / Chrome sync) and fall back to
`storage.local`. Changes apply to open tabs immediately.
The settings page follows changes made elsewhere while it is open, and saves
only the keys it changed. For site and player layer rules, the most specific
matching domain wins, whatever the order of the list (`FFS_bestRule`).
