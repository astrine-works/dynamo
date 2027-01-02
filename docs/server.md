# Server

```js
import { dynamo } from 'dynamo-proxy';
const dy = dynamo(options);
```

`dynamo()` does not listen on anything. It returns handlers you plug into your own HTTP or HTTPS
server:

| Member | Description |
|---|---|
| `dy.handle(req, res)` | Answer a request under `base`. Returns `false` if it is not dynamo's. |
| `dy.upgrade(req, socket, head)` | The same for WebSocket upgrades. |
| `dy.middleware(req, res, next)` | `handle` in connect/Express form. |
| `dy.close()` | Close upstream connections and the TURN server. |
| `dy.base` | The base path in use. |

## Options

```js
const dy = dynamo({
	base: '/dynamo/',
	filter: (url, req) => !url.hostname.endsWith('.internal'),
	timeout: 60_000,
	turn: { port: 3478, externalIp: '203.0.113.7' },
});
```

| Option | Default | Description |
|---|---|---|
| [`base`](#base) | `'/dynamo/'` | URL directory everything is served under. |
| [`filter`](#access-control) | allow all | `(url, req) => boolean`; return `false` to refuse a destination. |
| [`allowPrivate`](#private-addresses) | `false` | Allow loopback, private and link-local destinations, and the machine's own addresses. |
| [`origins`](#websockets-from-other-origins) | `[]` | Other origins whose pages may open WebSockets here, and load proxied URLs. |
| `maxBody` | 256 MB | Largest request body, in bytes. Bodies are held in memory. |
| `isolation` | off | Your proxy's own host, `'proxy.example'`: serve every site from a subdomain of it. Experimental: see [site isolation](isolation.md). |
| `secret` | random | What the [sealed relay](transports.md#what-the-relay-hides)'s key comes from. Give servers behind one load balancer the same long random string. |
| `timeout` | `30000` | Upstream connect/response timeout, in ms. |
| [`impersonate`](transports.md#tls-fingerprints) | `true` | Use curl-impersonate, when installed, so HTTPS requests look like the visitor's browser. |
| `impersonateProfiles` | from `PATH` | `{ firefox: [[133, '/path/curl_firefox133']], chrome: [...] }`, oldest first. |
| [`turn`](transports.md#webrtc) | UDP 3478 | `{ port, bindHost, externalIp }`, or `false` to disable WebRTC. |
| `dist` | the package's `dist/` | Where the built browser files are. |
| `watch` | `false` | Re-read built files on every request. For development. |

### `base`

The server option and the page option must match, and both need the leading and trailing slash:

```js
const dy = dynamo({ base: '/p/' });     // server
const page = new Dynamo({ base: '/p/' }); // browser, loaded from /p/host.js
```

## Access control

**By default the server is an open proxy.** Anyone who can reach it can fetch anything through it,
open raw TCP connections through the Wisp endpoint, and obtain TURN credentials. On anything that is
not localhost, do at least one of the following.

### Authenticate in front of dynamo

Wrap both entry points. This protects every route, and is the recommended approach:

```js
const allowed = (req) => sessions.has(parseCookies(req.headers.cookie).session);

createServer((req, res) => {
	if (req.url.startsWith(dy.base) && !allowed(req)) return res.writeHead(401).end();
	if (dy.handle(req, res)) return;
	app(req, res);
}).on('upgrade', (req, socket, head) => {
	if (!allowed(req) || !dy.upgrade(req, socket, head)) socket.destroy();
});
```

Cookie-based auth works without further setup: the browser sends your origin's cookies on all of
dynamo's requests. They are **not** forwarded to proxied sites.

### Restrict destinations with `filter`

```js
const dy = dynamo({
	filter: (url) => ['example.com', 'wikipedia.org'].some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
});
```

What `filter` receives depends on the route:

| Traffic | `url` | `req` |
|---|---|---|
| Relay, multiplexed relay, WebSockets | the full URL | the incoming request |
| Conduit (Wisp), the default transport | `tcp://host:port` | **not passed** |

Host names arrive in lower case and without a trailing dot, and addresses in their usual form. The
answer has to come at once: a filter that returns a promise, or throws, refuses the destination.

Under conduit the TLS connection belongs to the browser, so the server only ever learns the host and
port. Write filters that decide on `url.hostname`, do not assume `req` is there, and if you need
per-user or per-path rules, use `transport: 'auto'` or authenticate in front.

### WebSockets from other origins

Browsers let any page open a WebSocket to any server, so dynamo answers only those whose `Origin` is
its own host. If you use one server's Wisp endpoint from another site's page, name that site:

```js
const dy = dynamo({ origins: ['https://app.example.com'] });
```

Behind a reverse proxy, `Host` or `X-Forwarded-Host` has to carry the name visitors use.

The same goes for images, scripts and other files that another site's page loads by a proxied URL
(`<img src="https://proxy.example/dynamo/~/…">`): they are refused unless that site is in `origins`.
Such a site has to send a `Referer`, which browsers do unless its page says not to.

## Private addresses

Unless `allowPrivate` is set, dynamo refuses to connect to loopback, private and link-local
addresses, and to the machine's own public ones (such a connection would pass inside your firewall),
on every route, checking the **resolved** address (so a public name that points at
`127.0.0.1` is refused too). This is what stops visitors from reaching your database, your router or
a cloud metadata service through the proxy. Leave it off outside local development.

A site hosted on the same machine as dynamo is therefore not reachable through it when its name
resolves to an address of that machine. Other machines on your network with public addresses (IPv6,
often) are not recognised as yours: keep those behind their own firewall.

Ports that browsers refuse to connect to (25, 6667 and [the rest of the
list](https://fetch.spec.whatwg.org/#port-blocking)) are refused in any case.

## Routes

Everything lives under `base`:

| Path | Kind | Purpose |
|---|---|---|
| `host.js`, `host.mjs` | static | The page API. |
| `sw.js`, `client.js`, `conduit-worker.js` | static | Service worker, in-page runtime, conduit's SharedWorker. |
| `epoxy.js`, `libcurl.js` | static | Conduit's clients, each only if its optional dependency is installed. |
| `~/…` | HTTP | Proxied URLs. Normally answered by the service worker before they reach you. |
| `r` | HTTP | The relay. |
| `k` | HTTP | The public key the worker seals relay traffic to. |
| `m` | WebSocket | The multiplexed relay. |
| `w` | WebSocket | Relay for proxied pages' WebSockets. |
| `c` | WebSocket | Wisp, for conduit. |
| `rtc` | HTTP | Short-lived TURN credentials. |

`sw.js` is always revalidated and carries `Service-Worker-Allowed`. Other files are served with
`ETag`s, long-lived where the URL is versioned, and compressed with Brotli or gzip.

## Using the rewriters alone

The JavaScript and HTML rewriters are exported for tooling:

```js
import { rewriteJs, unrewriteJs } from 'dynamo-proxy/rewriter';
```

They are internals: their names and behaviour change between releases.
