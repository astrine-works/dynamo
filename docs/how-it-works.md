# How it works

A service worker sees every request a page it controls makes, cross-origin ones included. dynamo
builds on that: **URLs do not need rewriting to be intercepted**, so it rewrites very little and
emulates the rest.

## The life of a request

```mermaid
sequenceDiagram
  participant P as Proxied page
  participant W as Service worker
  participant S as Your server
  participant T as Site
  P->>W: fetch
  W->>W: find the real URL, add cookies and browser headers, apply CORS
  W->>S: transport (Wisp or relay)
  S->>T: request
  T-->>W: response
  W->>W: rewrite if HTML, script or CSS
  W-->>P: response
```

The worker does what the browser would have done had the page been on its real origin: the cookie
jar (SameSite, `Secure`, `__Host-` rules), CORS including preflights, `Origin`, `Referer`,
`Sec-Fetch-*` and client hints, and redirects.

## What gets rewritten

| Content | Changed |
|---|---|
| HTML | navigation targets (`a`, `form`, `iframe`…), inline scripts, `on*` handlers, `srcdoc`; one script tag is injected |
| JavaScript | `location`, `top`, direct `eval`, `import.meta`, `postMessage`, computed member access |
| CSS | `url()` and `@import` that name another origin |
| Everything else | nothing; it streams through |

The HTML rewriter is streaming and edits bytes in place, so legacy encodings survive. The JavaScript
rewriter does not build a syntax tree: it scans for the few constructs that matter and looks at the
surrounding context. Every edit can be reversed, so a page reading its own source sees the original.

## The in-page runtime

`client.js` runs before anything else in every proxied document and worker. It:

- answers the rewritten names (`location`, `top`, `eval`) with values for the site's real origin;
- hooks DOM APIs that would reveal or lose the proxy: URL-reading properties, markup insertion,
  CSSOM, `postMessage`, workers, WebSockets, WebRTC, history, performance entries;
- partitions `localStorage`, `IndexedDB`, caches and channels per site, since all sites share your
  origin (unless [site isolation](isolation.md) is on);
- makes hooked functions look native to `Function.prototype.toString` and to stack traces.

Cookies are stored by the service worker in IndexedDB and mirrored to pages for `document.cookie`.

## Source layout

| Path | Contents |
|---|---|
| `src/host/` | the page API (`host.js`) |
| `src/sw/` | the engine that answers requests, its service worker and the relay transport |
| `src/hub/` | [site isolation](isolation.md): a SharedWorker running one engine per site, and what connects the sites' origins to it |
| `src/client/` | the in-page runtime |
| `src/conduit/` | Epoxy or libcurl.js in a SharedWorker, and the fallback logic |
| `src/shared/` | URL codec, cookie jar, JavaScript and HTML rewriters |
| `server/` | Node handler, upstream client, Wisp, TURN, curl-impersonate |
| `bench/semantics/` | behaviour comparison: each case runs directly and proxied, results must match |

## Developing

```sh
npm run build      # rebuild dist/ (node build.js --dev for unminified with source maps)
npm test           # unit and integration tests

# behaviour comparison: needs playwright-core, Chrome, and the demo on :8080 (or set PORT)
DY_ALLOW_PRIVATE=1 npm run demo &
CHROME=/path/to/chrome PLAYWRIGHT=playwright-core node bench/semantics/run.mjs
```

When changing browser-side behaviour, add a case to `bench/semantics/cases.mjs`: it compares against
a real browser, which is the only reliable specification.
