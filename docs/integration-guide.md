# Dynamo integration guide

How to put `dynamo-proxy` (v0.3.x, alpha) into your own site. A one-page cheat sheet is at the end.

## 1. How it fits together

```
 your page ── <script src="/dynamo/host.js"> ──► new Dynamo()  registers the service worker
                                                       │
 <iframe> ──► /dynamo/~/https:example.com/path ◄───────┘  the worker answers proxied URLs
                         │
                         ├─ conduit (default): TLS in the browser via Epoxy over Wisp (/dynamo/c)
                         └─ relay: your Node server fetches upstream (/dynamo/r, /dynamo/m, /dynamo/w)
```

You add two things: a **server** (Node ≥ 18) that serves everything under one directory
(`/dynamo/` by default), and a **page** that loads `host.js` and drives an iframe.

## 2. Install

```sh
npm install dynamo-proxy
npm install @mercuryworkshop/epoxy-tls   # optional: enables the default "conduit" transport (AGPL-3.0-only)
```

Without Epoxy, Dynamo falls back to the relay automatically (a console warning is logged).
The package ships a prebuilt `dist/`. If you work from a git clone, run `node build.js` first.

## 3. Server

### Plain Node

```js
import http from 'node:http';
import { dynamo } from 'dynamo-proxy';

const dy = dynamo({
  filter: (url, req) => !/\.internal$/.test(url.hostname), // see "Securing it"
});

http.createServer((req, res) => dy.handle(req, res) || myApp(req, res))
  .on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
  .listen(8080);
```

`dy.handle` returns `true` when it served the request, so fall through to your own code otherwise.
`dy.upgrade` must be wired: WebSockets, the multiplexer and conduit all arrive as upgrades.

### Express

```js
const app = express();
app.use(dy.middleware);
createServer(app)
  .on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
  .listen(8080);
```

A working copy is in [`examples/express.mjs`](../examples/express.mjs); `node build.js && node demo/server.js`
runs a browser UI.

### Server options

| option | default | notes |
|---|---|---|
| `base` | `'/dynamo/'` | URL directory for everything. Keep the trailing slash. |
| `allowPrivate` | `false` | Allow loopback/private destinations. Turn on for local testing only. |
| `filter(url, req)` | none | Return `false` to refuse (403). Applies to the relay, WebSockets and conduit. |
| `timeout` | `30000` | Upstream timeout, ms. |
| `http2` | `true` | HTTP/2 to upstreams that offer it. |
| `impersonate` | `true` | Browser TLS/HTTP/2 fingerprint via curl-impersonate, if installed (relay only). |
| `turn` | auto | `false` disables WebRTC. `{ port, externalIp, bindHost }` configures the TURN server. |
| `dist` | `dist/` | Location of built client files. |

## 4. Page

```html
<script src="/dynamo/host.js"></script>   <!-- also dist/host.mjs for ES modules -->
<iframe id="view" style="border:0;width:100%;height:90vh"></iframe>
<script>
  const dy = new Dynamo();
  const view = dy.frame(document.getElementById('view'));
  view.go('https://example.com');
</script>
```

### Building a browser UI

```js
const dy = new Dynamo({ codec: 'xor' });
await dy.ready;                                  // service worker is controlling proxied pages

const view = dy.frame(iframe);
form.onsubmit = (e) => { e.preventDefault(); view.go(input.value); };   // URL or search text
back.onclick = () => view.back();
fwd.onclick = () => view.forward();
reload.onclick = () => view.reload();
view.onnavigate((realUrl) => { input.value = realUrl; });                // also fires on same-document nav
```

- `dy.resolve(text)` turns address-bar text into a URL or a search URL (set `search: 'https://duckduckgo.com/?q=%s'`).
- `dy.encode(url)` / `dy.decode(proxiedUrl)` convert between real and proxied URLs, e.g. for `<a href>` links you generate.
- Proxied pages live at `/dynamo/~/https:example.com/real/path?q=1#frag`. Only the origin is encoded.

### Client options

| option | default | notes |
|---|---|---|
| `base` | `'/dynamo/'` | Must match the server. |
| `codec` | `'plain'` | `'xor'` obfuscates the origin in proxied URLs. |
| `search` | a search engine URL | Template containing `%s`. |
| `transport` | `'conduit'` | `'auto'` / `'http'` / `'mux'` use the relay. Use the relay for sites that fingerprint TLS. |
| `directWebSockets` | none | Hosts (`'*.example.com'` allowed) whose WebSockets the browser opens itself. Exposes the user's IP. |
| `webrtc` | relay-only | `{ iceServers }` for your own TURN, or `{ direct: true }` to let the browser connect itself. |
| `conduit` | | `{ module: '/path/epoxy.js' }` to serve Epoxy from elsewhere. |
| `debug` | `false` | Logs refused requests to `BroadcastChannel('dynamo-debug')` and `/dynamo/~/!/log`. |

### Static site + external Wisp server

No Node server is needed if the transport is conduit and you have a Wisp v2 server elsewhere.

1. Put these in your site's `<base>` directory (default `/dynamo/`): `host.js`, `sw.js`, `client.js`,
   `conduit-worker.js`, `conduit-bridge.js` and `epoxy.js`. The easy way is the copy command (see
   "Frameworks and bundlers" below): `npx dynamo-proxy assets static/dynamo`. By hand, the first five are
   in the package's `dist/`, and `epoxy.js` is
   `node_modules/@mercuryworkshop/epoxy-tls/epoxy-bundled.js` (AGPL-3.0-only, so you are distributing it).
2. Point the page at your Wisp server:
   ```html
   <script src="/dynamo/host.js"></script>
   <script>
     const dy = new Dynamo({
       transport: 'conduit',
       conduit: { wisp: 'wss://wisp.example.com/' },   // must speak Wisp v2
     });
     await dy.ready;
     dy.frame(document.getElementById('view')).go('https://example.com');
   </script>
   ```

Limits of this setup:
- There is no relay (`/dynamo/r`). If Epoxy is unreachable (`HEAD <base>epoxy.js` must return 200) or the
  browser has no `SharedWorker`, requests fail instead of falling back. Watch for the console warning
  "conduit is unavailable".
- Proxied links opened cold (`/dynamo/~/…` with no worker registered) 404, because only the Node server
  registers the worker for them. Always load a page that runs `new Dynamo()` first.
- `filter` and `allowPrivate` are server options, so the Wisp server must enforce its own policy.
- Not available: `transport: 'auto'`, curl-impersonate, `directWebSockets`, and the built-in TURN server
  (use `webrtc: { direct: true }` or your own `iceServers`).
- Serve over HTTPS and keep `sw.js` uncached (`Cache-Control: no-cache`).

### Frameworks and bundlers (Svelte, React, Vue, Vite, …)

Only the `Dynamo` class is imported by your code, so only it goes into your bundle. `sw.js`, `client.js`,
`conduit-bridge.js`, `conduit-worker.js` and `epoxy.js` are loaded by URL (by the browser, the worker, or
the proxied pages themselves) and must stay separate files under `<base>`.

```sh
pnpm add dynamo-proxy @mercuryworkshop/epoxy-tls   # Epoxy as a direct dependency: pnpm hides transitive ones
```

```jsonc
// package.json
"scripts": {
  "predev":   "dynamo-proxy assets static/dynamo",   // public/dynamo for plain Vite
  "prebuild": "dynamo-proxy assets static/dynamo"
}
```

`dynamo-proxy assets <dir>` copies `host.js` (for plain script tags), `sw.js` and the three client/worker files from the package and, if
`@mercuryworkshop/epoxy-tls` is installed, `epoxy.js`. Import the page API from `dynamo-proxy/host`
(it touches `window`, so keep it out of server-side rendering):

```svelte
<script>
  import { onMount } from 'svelte';
  let iframe;
  onMount(async () => {
    const { Dynamo } = await import('dynamo-proxy/host');
    const dy = new Dynamo({ conduit: { wisp: 'wss://wisp.example.com/' } });
    await dy.ready;
    dy.frame(iframe).go('https://example.com');
  });
</script>
<iframe bind:this={iframe} title="proxy" />
```

Do not load `host.js` with a script tag as well; use one or the other.

## 5. Securing it

The relay is an **open proxy** for anyone who can reach it. Before going public:

1. Put your own auth in front of `dy.handle`/`dy.middleware`, or check a session in `filter`.
2. Use `filter` to block destinations and rate-limit:
   ```js
   dynamo({ filter: (url, req) => isLoggedIn(req) && !blocked.has(url.hostname) })
   ```
3. Leave `allowPrivate` off so pages cannot reach your internal network.
4. Serve over HTTPS. Service workers require a secure context (localhost is exempt).

## 6. Deployment notes

- **Reverse proxy / CDN**: forward WebSocket upgrades for `/dynamo/` (conduit, mux and WebSockets need them).
- **WebRTC**: open UDP 3478 and set `turn.externalIp` if the machine's first IPv4 is not its public address.
  Behind an HTTP-only CDN, use `webrtc: { direct: true }` (users' real IPs are then visible to peers) or `turn: false`.
- **Bot-protected sites** (Cloudflare etc.): conduit's TLS handshake is not a browser's. Use
  `transport: 'auto'` and install curl-impersonate on the server (`curl_chromeNN` / `curl_firefoxNN` in `PATH`).
- **Multiple apps on one origin**: the service worker scopes to `base`; change `base` on both sides to move it.
- **Custom transport**: set `self.dynamoTransport = { request(url, init) }` before the worker's first fetch.

## 7. Troubleshooting

| symptom | check |
|---|---|
| Nothing loads, `dy.ready` never resolves | Page is not on HTTPS/localhost, or `/dynamo/host.js` 404s (run `node build.js`). |
| Console: "conduit is unavailable" | `@mercuryworkshop/epoxy-tls` is not installed, or no SharedWorker. The relay is used instead; this is fine. |
| WebSockets fail | `dy.upgrade` not wired, or the reverse proxy drops upgrades. |
| 403 "refused" | Your `filter` returned `false`, or the target is private and `allowPrivate` is off. |
| Site shows a bot challenge | Use `transport: 'auto'` plus curl-impersonate. |
| Need to see what is blocked | `new Dynamo({ debug: true })`, then open `/dynamo/~/!/log`. |

---

## Cheat sheet

```sh
npm i dynamo-proxy [@mercuryworkshop/epoxy-tls]
```

**Server**
```js
const dy = dynamo({ filter, allowPrivate, base, turn, impersonate });
server.on('request', (q, s) => dy.handle(q, s) || app(q, s));   // or app.use(dy.middleware)
server.on('upgrade', (q, s, h) => dy.upgrade(q, s, h) || s.destroy());
```

**Page**
```html
<script src="/dynamo/host.js"></script>
<script>
  const dy = new Dynamo({ codec: 'xor', transport: 'auto' });
  await dy.ready;
  const f = dy.frame(iframe);  f.go(textOrUrl);  f.back();  f.forward();  f.reload();  f.onnavigate(fn);
  dy.encode(url);  dy.decode(url);  dy.resolve(text);
</script>
```

| URL under `/dynamo/` | purpose |
|---|---|
| `host.js` | page API (`Dynamo`) |
| `~/https:host/path` | proxied page |
| `r` | HTTP relay |
| `m` | multiplexed WebSocket relay |
| `w` | page WebSocket splice |
| `c` | Wisp (conduit) |
| `epoxy.js` | Epoxy client (if installed) |
| `~/!/log` | debug log (`debug: true`) |

| I want to… | Do |
|---|---|
| Test locally | `allowPrivate: true` |
| Restrict users or sites | `filter` |
| Hide the origin in URLs | `codec: 'xor'` |
| Beat TLS-fingerprint bot checks | `transport: 'auto'` + curl-impersonate |
| Skip UDP setup for WebRTC | `webrtc: { direct: true }` |
| Turn WebRTC off | server `turn: false` |
| Debug blocked requests | `debug: true` |
