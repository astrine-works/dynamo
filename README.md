> [!CAUTION]
> **Dynamo is in Alpha.** The API works and the benchmark scores are real, but expect
> breaking changes, missing docs, and rough edges. Bug reports and pull requests welcome.

<h1 align=center>dynamo</h1>

The best rewriter engine on the internet! Dynamo is a service-worker web proxy engine that is small, fast, and faithful to the web platform.

## What makes Dynamo so good?
- **169 / 169** web-platform fidelity checks and **0 / 80** escape vectors on
  [powerMouse's benchmark battery](https://github.com/Fracital/powerMouse/tree/master/bench)
  (the best published proxy, STomp, is at 159 / 169; Scramjet 120; Ultraviolet 90)
- **~44 KB** brotli shipped to the browser, all of it (Scramjet: 861 KB, STomp: 2.7 MB)
- **~375 MB/s** JavaScript rewriting on the bench's 15 MB script corpus
  (Scramjet 3.0: 65 MB/s, Ultraviolet: 12 MB/s), with every output still parsing
- no WebAssembly, no TLS in JavaScript, no AST, no dependencies at run time

> TL;DR: Dynamo has perfect fidelity benchmarks, 0 leaks, and it's also tiny and fast (44 kb, 375mb/s rewriting speed)

```js
// server
import { dynamo } from 'dynamo-proxy';
const dy = dynamo();
http.createServer((req, res) => dy.handle(req, res) || app(req, res))
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
```

```html
<!-- page -->
<script src="/dynamo/host.js"></script>
<iframe id="view"></iframe>
<script>
	const dy = new Dynamo();
	dy.frame(document.getElementById('view')).go('https://example.com');
</script>
```

That's the whole integration. `demo/` has a small browser UI: `node build.js && node demo/server.js`.
For a step-by-step walkthrough and a cheat sheet, see the [integration guide](docs/integration-guide.md).

## Why it's different

Every other proxy rewrites every URL it can find in HTML, CSS and JavaScript, and then hooks every
getter in the DOM to hide what it did. dynamo starts from a different observation: **a service worker
already sees every request a controlled page makes**, cross-origin ones included. So:

- **URLs stay as the page wrote them.** Proxied pages live at
  `/dynamo/~/https:example.com/real/path?real=query#frag`: only the origin is encoded (optionally
  xor-obfuscated with `codec: 'xor'`), so relative URLs, `..`, GET forms and fragments resolve
  correctly in the browser itself. Subresource URLs, CSS, `srcset`, import specifiers and import maps
  are never rewritten; getters return real values because they were never changed.
- **The JavaScript rewriter only touches what can't be done any other way**: `location`, `top`, direct
  `eval`, `import.meta`, `postMessage` (so the browser attributes messages to the right realm), and
  computed access on `window`/`document`. It doesn't parse: V8's own regex engine jumps between quotes,
  slashes and those names, and the few context questions (is this `/` a regex? is this `location` an
  object key?) look backwards over recorded string/comment spans. Scripts that need nothing come back as
  the same string. Every edit is reversible, so `script.textContent` reads back the original.
- **HTML is rewritten as a stream, byte-for-byte.** Only navigation targets (`a`/`form`/`iframe`/…),
  inline scripts, `on*` handlers and `srcdoc` change. Legacy encodings are preserved by working on bytes.
- **The network is the browser's.** The relay is an HTTP endpoint the service worker calls with normal
  `fetch()`: upstream `Cache-Control`/`ETag`/`Content-Encoding` come back as real headers, so the
  browser's own HTTP cache, revalidation and native decompression do the work. Over HTTP/2 or HTTP/3
  everything multiplexes on one connection; when the relay is reached over HTTP/1.1 (six connections
  per host), the service worker notices and moves overflow onto one multiplexed WebSocket
  (`server/mux.js`, decompressed natively with `DecompressionStream`). Upstream, the relay speaks
  HTTP/2 to servers that offer it, one connection per origin. Page WebSockets are spliced as raw
  sockets after the upstream handshake (no frame parsing anywhere).

What the runtime does emulate, it emulates properly: location and document URLs, `origin`,
`top`/`parent`/`frameElement`/`opener` with a cross-origin membrane, `postMessage` origins and sources,
per-origin storage partitions (keyed by top-level site like Chrome), a cookie jar with SameSite/Secure/
`__Host-` rules, CORS (preflights included), `Origin`/`Referer`/`Sec-Fetch-*`/client hints, redirects
with real `response.url`/`redirected`/`type`, workers (blob and module included), blob URL origins,
history and the Navigation API, `Function.prototype.toString` of everything it hooks, and stack traces.

## Benchmarks

Measured with [powerMouse's harness](https://github.com/Fracital/powerMouse/tree/master/bench) on an
AMD Ryzen 7 5800X3D, Chrome 160, through its fidelity battery and offline rewriter scenario. dynamo's
adapter is in `bench/contender/`.

| | dynamo | STomp* | Scramjet | Ultraviolet | powerMouseV1 |
|---|---|---|---|---|---|
| fidelity checks equal to native (of 169) | **169** | 159 | 120 | 90 | 36 |
| escape vectors leaked (of 80) | **0** | 0 | 2 | 10 | 37 |
| rewriter alone, MB/s (same machine) | **~375–445** | 62* | 65 | 12 | 258† |
| shipped to the browser, brotli | **44 KB** | 2,712 KB | 861 KB | 702 KB | 1 KB‡ |

\* STomp's numbers are from powerMouse's published RESULTS.md (a different machine); the others ran here.
† powerMouseV1's "rewriter" is a single string replace that parses nothing.
‡ powerMouseV1 rewrites on its server.

`node bench/rewrite-speed.mjs <corpus-dir> <powerMouse>/bench/lib/scripts.mjs` reproduces the rewriter
numbers; `bench/contender/` plugs dynamo into the full harness.

Real sites checked by hand while building: YouTube (watch pages play, MSE/SABR streaming), GitHub
(Turbo navigation), Reddit (including its JS challenge), Wikipedia, Discord's login, Twitch (UI, chat
over WebSocket, GraphQL, video playback), Google's homepage.

## Integration

### Server

`dynamo(options)` returns `{ handle(req, res), upgrade(req, socket, head), middleware }`. Everything is
under one directory (`/dynamo/` by default): the built files, the relay (`/dynamo/r`), the WebSocket
splice (`/dynamo/w`) and the proxied URLs (`/dynamo/~/…`, which the service worker answers; the server
answers them too for the few contexts no service worker controls, and registers the worker if a proxied
link is opened cold).

| option | default | |
|---|---|---|
| `base` | `'/dynamo/'` | the URL directory |
| `allowPrivate` | `false` | let pages reach loopback/private addresses (needed for local testing) |
| `filter(url, req)` | | return `false` to refuse a destination (auth, allow-lists, rate limits) |
| `timeout` | `30000` | upstream timeout, ms |
| `http2` | `true` | speak HTTP/2 to upstream servers that offer it |
| `impersonate` | `true` | send https requests with the requesting browser's own TLS and HTTP/2 fingerprint (needs [curl-impersonate](https://github.com/lexiforest/curl-impersonate); see Limits) |
| `dist` | `dist/` | where the built files are |

With express: `app.use(dy.middleware)` and `server.on('upgrade', dy.upgrade)`.

The relay is an open HTTP proxy for whoever can reach it. Put `filter` (or your own auth in front of
`handle`) to use on anything public.

### Page

`new Dynamo({ base, codec, search, debug, transport, directWebSockets, webrtc })`:

- `dy.ready`: resolves once the service worker controls proxied pages
- `dy.encode(url)` / `dy.decode(url)`: real ⇄ proxied
- `dy.resolve(input)`: what an address bar's text means (URL or search)
- `dy.frame(iframe)`: `{ go(input), url, back(), forward(), reload(), onnavigate(fn) }` (`onnavigate`
  also fires on same-document navigations)

`codec: 'xor'` hides the origin in proxied URLs. `transport` is `'conduit'` (default: TLS happens in the
browser, through Epoxy over Wisp; used where the server serves `epoxy.js` and the browser has
SharedWorker, otherwise the relay answers) or one of the relay's own modes, `'auto'`, `'http'`, `'mux'`.
`directWebSockets: ['gateway.discord.gg', '*.example.com']` lets the browser open those hosts'
WebSockets itself instead of through the relay: the connection then leaves from the user's own
browser (its address, its network's filtering) with the proxy's origin as `Origin`, so use it only for
services that refuse the relay and do not check `Origin`. `debug: true` makes the service worker report every
request it refuses on the `dynamo-debug` BroadcastChannel and keep a log at `/dynamo/~/!/log`.

WebRTC needs nothing configured. Peer-to-peer media cannot cross a web proxy, so every
`RTCPeerConnection` is forced to `iceTransportPolicy: 'relay'` through the proxy's own TURN server
(`server/turn.js`, RFC 5766 over UDP, started by the first page that makes a connection). The browser
talks only to that server and the peer sees only its address; the STUN/TURN servers and policy a page asks
for are never used (and read back unchanged by `getConfiguration()`). Credentials are short-lived and
HMAC-derived, and peers on private, loopback or multicast addresses are refused unless `allowPrivate`.
Open UDP 3478 to the internet (it takes another free port if 3478 is busy), and when the machine's first
non-loopback IPv4 is not the address peers reach it at, say so: `dynamo({ turn: { port: 3478, externalIp: '203.0.113.7' } })`.
`dynamo({ turn: false })` turns WebRTC off (calls fail, nothing leaves the browser). To use your own TURN servers
instead: `new Dynamo({ webrtc: { iceServers: [{ urls: 'turn:turn.example.com:3478?transport=udp', username, credential }] } })`.
WebTransport stays off.

If the viewers' addresses showing to a service is acceptable, and the relay is more trouble than it
is worth (a CDN in front that carries only HTTP, no UDP to open), WebRTC can go direct:
`new Dynamo({ webrtc: { direct: true } })`. Connections are then the page's own, made by the browser
from the user's machine with the servers the page names (Google's public STUN where it names none),
so the service and its peers see the user's real addresses. Nothing needs opening on the proxy. Cloud
gaming (GeForce NOW) is the usual reason.

### Custom transports

The service worker's transport is one function. Set `self.dynamoTransport = { request(url, init) }`
before the worker's first fetch to route requests elsewhere; it returns
`{ status, statusText, headers: [name, value][], body, arrayBuffer() }`.

## Building

```sh
npm install
node build.js        # dist/client.js, dist/sw.js, dist/host.js, dist/host.mjs
npm test
```

## Limits

- Bot defences (Cloudflare, PerimeterX) compare a request's TLS handshake and HTTP/2 settings with
  its `User-Agent`. Node's, and Epoxy's, are nobody's browser, so those sites refuse the page whatever
  its JavaScript looks like. When the curl-impersonate commands `curl_firefoxNN` / `curl_chromeNN` are
  in the relay's `PATH`, the relay sends https requests through the profile nearest the browser's
  `User-Agent` (Firefox 161 → `curl_firefox160`, Chrome and Edge → `curl_chrome`), and the
  fingerprint a server sees is the browser's own (checked against `tls.peet.ws`: identical JA3, JA4
  and HTTP/2 fingerprint to a direct Firefox). Browsers with no profile (Safari), and machines
  without the commands, use the plain upstream. It costs a `curl` process per request (at most 24 at
  once) and responses reach the page uncompressed. WebSocket upgrades are not impersonated. The
  **conduit** transport (the default; `@mercuryworkshop/epoxy-tls` via Wisp v2) does its TLS in the
  browser and never touches the relay, so none of that applies to it: its handshake is Epoxy's, not a
  browser's. For sites that score the handshake, use the relay: `new Dynamo({ transport: 'auto' })`.
  The server serves Epoxy at `<base>epoxy.js` from the optional dependency `@mercuryworkshop/epoxy-tls`
  (AGPL-3.0-only, so it is not bundled in this MIT package: `npm install @mercuryworkshop/epoxy-tls`
  to use conduit). Without it, or with `conduit: { module: '/other/epoxy-bundled.js' }` unreachable, the
  relay is used.
- Scripts are rewritten by renaming `location`/`top`/`eval` and answering the new names with
  accessors. `Object.create(null)` objects answer through a hidden prototype, `with (obj)` looks
  past an `obj` that has no such property, a Proxy's traps are asked for the names as written, and
  a renamed function gets its `name` back, but a few things can still tell: `.location` on an
  object the engine itself makes without a prototype (a `{ __proto__: null }` literal, a regex
  match's `groups`); the `name` of a `class location {}` declaration, of a function named by its
  binding (`var top = function () {}`) or of a function expression right after an operator
  (`a || function top() {}`); and `Symbol.unscopables in Object.prototype`, which is how `with` is
  made to look past. A local binding named `eval` that gets called is taken for the real `eval`.
- WebRTC is relay-only through the proxy's TURN server (see above): no STUN/TURN server a page names is
  ever contacted and no candidate other than the relay is gathered, so the user's addresses stay home.
  It needs UDP reachable on the proxy's machine (a CDN in front that only carries HTTP will not do), and
  media takes the extra hop through it.
- `el.style.prop = 'url(blob:…)'` through a named CSS property isn't mapped (Chrome answers those
  through an interceptor); `setProperty`, `cssText`, stylesheets and markup are.
- Service workers registered by proxied pages are emulated as registrations that never activate.

## License

MIT
