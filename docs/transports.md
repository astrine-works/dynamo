# Transports

A transport is how a proxied request gets from the browser to the site. dynamo has two.

```mermaid
flowchart LR
  subgraph browser
    page[proxied page] --> sw[service worker]
  end
  sw -- "conduit: TLS bytes over Wisp" --> srv[your server]
  sw -- "relay: URL and headers" --> srv
  srv --> site[site]
```

| | Conduit (default) | Relay (`'auto'`) |
|---|---|---|
| TLS to the site is done by | the browser, using [Epoxy](https://github.com/MercuryWorkshop/epoxy-tls) or [libcurl.js](#libcurljs) | your server |
| Your server can read the traffic | no, only host and port | yes |
| A CDN or reverse proxy in front can read it | no, only host and port | no, it is [sealed](#what-the-relay-hides) |
| Handshake the site sees | Epoxy's or libcurl's | Node's, or your visitor's browser with [curl-impersonate](#tls-fingerprints) |
| HTTP cache | dynamo's own, in CacheStorage (256 MB) | the browser's |
| Server CPU | a byte pipe | parses and forwards HTTP |
| `filter` sees | host and port | full URL and request |
| Requires | Epoxy or libcurl.js, SharedWorker | nothing |

**Choose conduit** when visitors should not have to trust the server with page contents.
**Choose the relay** when sites you care about reject the proxy (bot protection), when you want to
filter by URL, or when you want the browser's own HTTP cache.

## Conduit

Epoxy is licensed AGPL-3.0, so this MIT package does not bundle it. It is an optional dependency;
check that it is there:

```sh
npm install @mercuryworkshop/epoxy-tls
```

If it is missing, or the browser has no SharedWorker, dynamo logs a warning and uses the relay.

Conduit also falls back per site, without any configuration. **Whatever goes through the relay is
readable by your server**, so do not promise visitors otherwise:

- Cloudflare challenge traffic (Turnstile, challenge requests, requests carrying a clearance cookie)
  goes through the relay.
- A page that refuses conduit with a 403 is retried through the relay, and if that works the site
  stays on the relay.
- A site whose connection fails in the browser's client is sent to the relay for ten minutes.

If your server must never read anything, turn the fallback off. What conduit cannot load then does not
load, and `ready` rejects where conduit cannot start at all:

```js
new Dynamo({ conduit: { fallback: false } });
```

Requests from contexts no service worker controls (see [Troubleshooting](troubleshooting.md#known-limitations))
still reach your server as ordinary requests for a proxied URL.

To use a Wisp server or an Epoxy build of your own:

```js
new Dynamo({ conduit: { wisp: 'wss://wisp.example.com/', module: '/vendor/epoxy-bundled.js' } });
```

If that Wisp server is another dynamo, it has to [name this page's
origin](server.md#websockets-from-other-origins).

### libcurl.js

Conduit's TLS and HTTP can come from [libcurl.js](https://github.com/ading2210/libcurl.js) instead of
Epoxy. It loads some sites Epoxy cannot, `gemini.google.com` among them. Install it on the server
(LGPL-3.0-or-later, not bundled) and ask for it in the page:

```sh
npm install libcurl.js@~0.7.5
```

```js
new Dynamo({ conduit: { client: 'libcurl' } });
```

dynamo relies on libcurl.js internals, so stay on 0.7. Compared with Epoxy:

- WebSockets carry no close code or reason in either direction: a close by the site reads as `1000`,
  and the site sees the connection end without a close frame.
- Incoming WebSocket messages are collected one per timer tick, which limits very busy sockets.
- The download is larger (about 2 MB before compression).

If it is not installed, the page logs a warning and uses the relay.

## The relay

```js
new Dynamo({ transport: 'auto' });
```

`'auto'` uses ordinary `fetch()` calls to the server. If it finds itself on HTTP/1.1, where a browser
opens only six connections per host, it moves overflow onto one multiplexed WebSocket. `'http'` and
`'mux'` force one or the other. Over HTTP/2, which you should be using in production, `'auto'` stays
on plain requests.

### What the relay hides

The service worker and your server agree on a key (ECDH on P-256, then AES-256-GCM) and encrypt what
they say to each other, on top of HTTPS: target URLs, request and response headers, cookies and bodies,
over plain requests and the multiplexed socket alike. A CDN or reverse proxy that ends TLS in front of
dynamo, and its logs, see sizes, timing, status codes, cache headers and which site-independent route
was asked.

It does not hide anything from:

- **your dynamo server**, which makes the request to the site. Use conduit for that.
- **something that changes what it forwards.** A proxy that rewrites responses could serve its own
  service worker. Sealing is against reading, not tampering.
- **proxied pages' WebSockets** under the relay, whose address and frames pass as they are (under
  conduit they are TLS from the browser).
- requests from contexts no service worker controls, which ask for a proxied URL directly.

The server makes a new key each time it starts. Servers behind one load balancer need the same one:
see the [`secret`](server.md#options) option.

## TLS fingerprints

Bot protection compares a connection's TLS and HTTP/2 fingerprint with its `User-Agent`. Node's
fingerprint matches no browser, so such sites refuse relay requests no matter what the page does.

If [curl-impersonate](https://github.com/lexiforest/curl-impersonate) is installed, the relay uses it
for HTTPS requests, choosing the profile nearest the visitor's browser (Firefox and Chrome-based
browsers).

1. Download a release for your platform.
2. Put the `curl_firefoxNNN` and `curl_chromeNNN` commands, and the binaries they call, in the
   server's `PATH`.
3. Restart the server. Profiles are detected at startup.

Costs and limits: one `curl` process per request, at most 24 at a time until they are answered;
responses reach the browser uncompressed; WebSocket handshakes are not impersonated; Safari has no
profile. Turn it off with `dynamo({ impersonate: false })`.

## WebSockets

Proxied pages' WebSockets are relayed through your server. Some services refuse connections from
server addresses. You can let the browser connect to chosen hosts itself:

```js
new Dynamo({ directWebSockets: ['gateway.discord.gg', '*.example.com'] });
```

Such a connection leaves from the visitor's own address, with your proxy's origin as `Origin`. Use
it only for services that need it and do not check `Origin`.

## WebRTC

Peer-to-peer media cannot pass through a web proxy, and left alone it would reveal the visitor's
address. So dynamo forces every proxied `RTCPeerConnection` to **relay-only** through a TURN server
built into the Node process. Nothing needs configuring in the page.

It needs:

- **UDP 3478 reachable from the internet** (another free port is picked if 3478 is taken).
- **The page's host name to reach this machine over UDP.** Browsers connect to `turn:<your host>`. A
  CDN or HTTP-only tunnel in front breaks this.
- **The right public address.** dynamo guesses the first non-loopback IPv4. Behind NAT or on most
  clouds that is a private address, so set it:

  ```js
  dynamo({ turn: { port: 3478, externalIp: '203.0.113.7' } });
  ```

Alternatives:

```js
// your own TURN servers (still relay-only)
new Dynamo({ webrtc: { iceServers: [{ urls: 'turn:turn.example.com:3478?transport=udp', username, credential }] } });

// direct connections: works without UDP on the proxy, but the service and its
// peers see the visitor's real IP address
new Dynamo({ webrtc: { direct: true } });
```

```js
// no WebRTC at all
dynamo({ turn: false });
```

The built-in server allows 8 allocations per client address and 2000 in total, issues credentials
valid for 24 hours, and refuses private peers unless `allowPrivate` is set. WebTransport is disabled.

## Custom transports

The service worker's relay transport is one object with one method. To replace it, define
`self.dynamoTransport` before `sw.js` runs:

```js
self.dynamoTransport = {
	async request(url, init) {
		// init: { method, keyed, loose, body, cache, signal }
		//   keyed, loose: [name, value][] request headers
		return { status, statusText, headers /* [name, value][] */, body, arrayBuffer };
	},
};
```

The page API always registers `<base>sw.js`, so the way to get that code in is to serve your own
build: copy `dist/` elsewhere, prepend your code to its `sw.js`, and pass that directory as the
server's [`dist`](server.md#options) option. Redo this after every upgrade.

It replaces the relay, so pair it with `transport: 'auto'`. This is an internal interface and may
change between releases.
