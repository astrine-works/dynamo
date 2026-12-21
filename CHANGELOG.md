# Changelog

All notable changes to `dynamo-proxy`. Format follows [Keep a Changelog](https://keepachangelog.com/);
versions follow [semver](https://semver.org/) (0.x: minor releases may change behaviour).

## [0.3.1] - 2026-12-21

### Added

- `new Dynamo({ webrtc: { direct: true } })`: WebRTC connections are made by the browser itself, with
  the page's own ICE servers (Google's public STUN when it names none), instead of being forced
  through the proxy's TURN server. The user's addresses are then visible to the service and its peers;
  in return the proxy needs no open UDP ports and works behind a CDN. For services such as GeForce NOW
  whose relay-only streams fail when the TURN server is not reachable.

## [0.3.0] - 2026-12-21

### Changed

- **Conduit is the default transport.** `new Dynamo()` does TLS in the browser (Epoxy over Wisp) when
  the server serves `<base>epoxy.js` (from the optional `@mercuryworkshop/epoxy-tls`, AGPL-3.0-only
  and so not bundled in this package) and the browser has SharedWorker; otherwise it uses the relay as before.
  `transport: 'auto' | 'http' | 'mux'` select the relay. The relay's curl-impersonate fingerprinting does
  not apply to conduit traffic. A request conduit cannot make (Epoxy's HTTP/2 client refuses some
  servers outright, gemini.google.com among them) is retried through the relay when it is a GET or HEAD,
  and that origin uses the relay for ten minutes.
- **Every request leaves the page in proxy form.** Subresources used to name their real host to the
  browser whenever a service worker controlled the page (`<img src="https://i.ytimg.com/…">`, stylesheets,
  scripts, fonts), so content blockers, tracking protection and the network panel saw it. Now the
  HTML rewriter always rewrites `src`/`srcset`/`href`/`poster`/`imagesrcset`/`style`, the service worker
  rewrites `url()` and `@import` in stylesheets, and the runtime does the same for what scripts set:
  element properties and attributes, `<style>` text, `style.cssText` / `setProperty` / property setters,
  `insertRule` / `replace` / `replaceSync`, Typed OM `attributeStyleMap`. Pages read back the URLs they
  wrote. `integrity` on stylesheets is dropped (the body changes). Import maps, static `import "https://…"`
  specifiers and `import()` of an absolute URL name the proxy too: a module is one instance per URL, so
  every way of naming it has to agree (Medium broke on two copies of React while only some did).
  Measured across 20 popular sites in Firefox, the browser sends nothing to a real host on 19; on the 20th
  (Reddit) one script request, and on YouTube's watch page three thumbnail requests, still name their real
  host. They reach the service worker and load; what asks for them is not found yet.

### Fixed

- `fetch(request)` lost the request's body once its URL moved to the proxy (a POST arrived empty:
  YouTube's player showed "An error occurred").
- `String(anchor)`, `attr.nodeValue` / `attr.textContent` and SVG `href.baseVal` returned the proxy URL
  instead of the real one; scripts that stringify a link and change its scheme sent the page to a
  doubly-encoded address. A proxied URL under the other scheme is now recognised as proxied.
- Brotli at quality 11 on the 1.7 MB Epoxy module blocked the server for two seconds on its first
  request; files over 256 KB use quality 6.

## [0.2.0] - 2026-12-20

The release for real-site compatibility: Roblox, Instagram, Discord, ChatGPT, YouTube, Microsoft and
Google sign-in were each walked through in a browser, and what broke was fixed.

### Added

- **Browser-fingerprint upstream.** Bot defences (Cloudflare, PerimeterX) compare a request's TLS
  handshake and HTTP/2 settings with its `User-Agent`; Node's and Epoxy's match no browser. With
  [curl-impersonate](https://github.com/lexiforest/curl-impersonate) installed (`curl_firefoxNN` /
  `curl_chromeNN` in `PATH`), the relay now sends https requests through the profile nearest the
  browser's own `User-Agent` (Firefox 161 → `curl_firefox160`, Chrome and Edge → `curl_chrome…`).
  Measured against `tls.peet.ws`: identical JA3, JA4, HTTP/2 fingerprint and header order to a direct
  Firefox. ChatGPT, which Cloudflare refused through the plain relay, loads. On by default when the
  commands are found; `impersonate: false` turns it off. Without the commands, or for a browser with no
  profile (Safari), nothing changes. The relay's private-address check still applies (the resolved
  address is pinned), redirects are never followed, bodies stream, and at most 24 `curl` processes run
  at once. Not covered: WebSocket upgrades, and the **conduit** transport (its TLS is Epoxy's).
- **WebRTC through a built-in TURN server** (`server/turn.js`, relay-only). No STUN/TURN server a page
  names is contacted and no other candidate is gathered, so the user's addresses stay home. Started by
  the first page that makes a connection. `turn: false` turns WebRTC off; `webrtc.iceServers` still
  accepts your own servers.
- `DY_IMPERSONATE=0` for the demo server, to compare the plain relay with the impersonating one.

### Fixed

**Conduit transport**
- Responses stream. They used to be buffered whole, which broke anything long-lived (video, event
  streams) and delayed everything else.
- `Set-Cookie` from the server was lost; it is now read from `rawHeaders`, where Epoxy keeps it.
- WebSocket binary frames arrive as an exact `ArrayBuffer` (or `Blob`, per `binaryType`) and sends
  accept `Blob` and typed arrays in order. Fixes the Discord gateway (`Expected array buffer`).
- The SharedWorker is fetched and named by build hash, so a new service worker never meets an old
  worker after an upgrade.

**Pages and frames**
- Sandboxed iframes: the `iframe.sandbox` property and its token list (`add`, `remove`, `toggle`,
  `replace`, `value`) are rewritten like the attribute, so frames get `allow-same-origin` and an
  emulated opaque origin.
- `srcdoc` frames start the runtime. Firefox reports the origin `"null"` there, which made the runtime
  throw before it ran; the origin now falls back to the frame's `origin`, then the document URL. This is
  what was stopping PerimeterX's iframe from working.
- Named child frames of a restricted window (`parent.frames['name']`) resolve to a same-origin child.
  Fixes Instagram's reCAPTCHA (`Blocked a frame…`).
- Cross-origin windows answer `env.view` correctly.
- `target=_top` form POSTs stay POSTs; the host used to turn them into a GET.

**Network**
- `fetch`, XHR and `EventSource` are always rewritten to proxy URLs, even when the service worker
  controls the page. Host-based blockers and tracking protection can no longer drop analytics and
  anti-bot collectors by their hostname.
- A Chromium `Request` is rebuilt only when its URL changes, so everything else about it survives.

**Fingerprint tells**
- Firefox ignores `Error.prepareStackTrace`, but has `Error.captureStackTrace`; the runtime took that
  for V8 and altered `Error.stack`. It now probes whether `prepareStackTrace` is honored. With the other
  fixes, a window-keys / prototypes / non-native-functions / `Error.stack` probe shows no difference
  between a direct and a proxied load in Chromium and Firefox.

**Diagnostics**
- A runtime that fails to start logs `[dynamo] runtime failed to start in <href> (origin, name, top, …)`
  instead of failing silently.
- With `?debug`, the service worker notes requests it let pass through uncontrolled.

### Rewriter

From the merged PRs #1 and #2 (thanks to @aerialascent):
- Object literals with `a * b`, class methods named `eval`, and calls to local `top` / `location`
  functions are no longer broken.
- `Object.create(null)` objects, `with (obj)` fall-through and renamed functions' `name` behave as
  native.
- A Proxy's traps are asked for `location` / `top` / `eval` as the page wrote them.

### Site support

What was walked through while preparing this release. "Relay" is `transport=http`, with curl-impersonate
installed; "conduit" is `transport=conduit`. Tested in headless Chromium 150 and, where noted, in Firefox 161.

| Site | Status | Notes |
|---|---|---|
| Wikipedia | Works | relay and conduit |
| YouTube | Works | search page lists results (19) on both transports; playback not re-tested in this round |
| Instagram | Works | login page renders, the form submits, reCAPTCHA frames load (confirmed in Firefox) |
| Discord | Works | login page with QR code; gateway WebSocket binary frames fixed |
| ChatGPT | Works (home) | relay with curl-impersonate and conduit load the app; the plain relay gets Cloudflare's "Just a moment…". Sending a message was not verified |
| Microsoft sign-in | Works | the account lookup returns the real answer |
| Google sign-in | Works in Firefox | fails in headless Chromium with or without these changes (environmental) |
| Roblox | Partial | login page, submit and the server's reply work (`Incorrect username or password`); PerimeterX's "Press and hold" was **not** seen to pass |
| Cloudflare-protected sites | Relay only | need curl-impersonate; conduit and the plain relay are refused |
| PerimeterX-protected sites | Not confirmed | handshake now identical to Firefox's, which let a PerimeterX site (Zillow) serve its real page to `curl-impersonate` where plain `curl` was blocked |

### Known limits

- PerimeterX's "Press and hold" was not seen to pass end to end in testing (the challenge could not be
  triggered in the test browsers); the relay's handshake is now identical to Firefox's, and the
  JavaScript surface matches a direct load.
- `curl-impersonate` costs a process per request and responses reach the page uncompressed.
- Google sign-in shows "Couldn't sign you in" in headless Chromium with or without these changes.

[0.2.0]: https://github.com/x8rr/dynamo/releases/tag/v0.2.0
