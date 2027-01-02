# Troubleshooting

## Debugging

Turn on the worker's log:

```js
const dy = new Dynamo({ debug: true });
new BroadcastChannel('dynamo-debug').onmessage = (e) => console.warn('[dynamo]', e.data.why, e.data.url);
```

Every request the service worker refuses is announced with its reason: a CORS rejection, an upstream
error such as `ENOTFOUND`, an exception. A JSON log of the last 300 entries, successful requests
included, is at `/dynamo/~/!/log`.

Proxied pages' own errors appear in the browser console as usual. The service worker has its own
console: `about:debugging` in Firefox, `chrome://serviceworker-internals` in Chrome.

Before reporting a site bug, try these, in order:

1. Load the site directly. Ads, DNS blockers and region locks fail there too.
2. Try `transport: 'auto'`. If that fixes it, the site objects to conduit's handshake.
3. Unregister the service worker and clear the site data for your proxy, then reload.

## Common problems

| Symptom | Cause and fix |
|---|---|
| `dynamo needs service workers (and a secure context)` | Served over plain HTTP from something other than `localhost`, or a private-browsing mode without service workers. |
| Pages load partly, then hang | The `upgrade` event is not wired up, or a reverse proxy drops WebSocket upgrades. |
| WebSockets are answered `403` | The page's origin is not the server's host: a reverse proxy changes `Host`, or the page is on another site. See [`origins`](server.md#websockets-from-other-origins). |
| Proxied `POST`s arrive empty (Express) | A body parser runs before `dy.middleware`. |
| `conduit is unavailable here` in the console | The client (Epoxy or libcurl.js) is not installed, or the browser has no SharedWorker. The relay is in use. |
| "Access denied", 403, or endless bot checks | The site rejects the connection's fingerprint. Use `transport: 'auto'` with [curl-impersonate](transports.md#tls-fingerprints). Some still refuse data-centre addresses, whatever you do. |
| `refusing private address` | The destination resolves to a private address, or to one of the server's own. For local testing only: `allowPrivate: true`. |
| `refusing port` | A port browsers connect to for no page, such as 25. |
| A frame stays empty, and the console says it `refused to be framed` | The site forbids it (`X-Frame-Options`, `frame-ancestors`), as it does without a proxy. |
| `431 Request Header Fields Too Large` | See [reverse proxies](deployment.md#behind-a-reverse-proxy). |
| Calls fail to connect | UDP to the TURN server is blocked, or `turn.externalIp` is wrong. |
| A chat or game socket is refused | The service blocks server addresses: see [`directWebSockets`](transports.md#websockets). |

### Console noise that is harmless

- Firefox prints `Failed to load ''. A ServiceWorker intercepted the request and encountered an
  unexpected error.` for redirects a service worker answers. The requests succeed.
- Sites' ad and tracking requests often fail DNS or CORS, as they do without a proxy.

## Known limitations

**Bot protection.** Sites can tell a proxy by its TLS fingerprint and server address.
curl-impersonate fixes the first. Cloudflare's full-page "Just a moment..." challenge may loop even
then; Turnstile widgets generally work.

**Scripts.** dynamo renames `location`, `top` and `eval` in page scripts and answers the new names
itself. Code that looks very closely can notice:

- `.location` on a regex match's `groups`, which the engine creates without a prototype.
- `{ ...window }`, which copies the proxy's own `location` (`Object.assign`, `Object.entries` and
  `Object.values` answer correctly).
- The `name` of a `class location {}`, of `var top = function () {}`, or of a function expression
  directly after an operator (`a || function top() {}`).
- `Symbol.unscopables in Object.prototype`.
- A local function you name `eval` and call is treated as the real `eval`.

**Security.**

- **Sites are not isolated from a hostile page**, unless you turn on [site isolation](isolation.md),
  which isolates tabs (not the frames inside one). Without it, all proxied sites share one real origin. The runtime
  keeps cookies and storage apart, but a page written to attack the proxy itself, not merely a buggy
  one, can reach other sites' data. For one, it can read another site's frame through `window[0]` or
  `frames[0]`, which browsers do not let a script hook. Do not sign in to anything sensitive through a
  proxy that also loads untrusted pages.
- A page's script can read the pixels of other sites' images, and the rules of their style sheets.
- Of a site's Content-Security-Policy only `frame-ancestors` and `sandbox` are kept. The rest is
  dropped, script rules included, so a policy that would have stopped an injected script does not.
- A script crafted to be slow to rewrite can hold up the service worker, and with it every proxied
  page in that visitor's browser. On the server, rewriting has a time limit.
- Other machines on the server's network that have public addresses are not recognised as private. See
  [private addresses](server.md#private-addresses).

**Platform features.**

- Service workers registered by proxied sites report as registered but never run, so offline mode
  and push notifications do not work.
- Scripts do not run in SVG or other XML opened as a page or in a frame, or in documents loaded by
  `<object>` or `<embed>`.
- WebRTC is relay-only through TURN unless you opt into [direct mode](transports.md#webrtc).
  WebTransport is disabled.
- `element.style.someProperty = 'url(blob:…)'` is not mapped in Chrome. `setProperty`, `cssText`,
  stylesheets and markup are.
- Anything tied to the real origin will not work: passkeys/WebAuthn, and third-party logins that
  check the redirecting origin.

## Reporting a bug

Include the URL, browser and version, transport (`conduit` or `auto`), whether it happens without the
proxy, and the `dynamo-debug` output.
