# Conduit: Wisp v2 transport for dynamo

A new opt-in transport layer that wraps `@mercuryworkshop/epoxy-tls` to solve TLS fingerprinting rejections on sites like Discord's gateway WebSocket.

## Problem

dynamo's relay makes upstream TLS connections with Node.js's built-in `https` module, which has a distinctly non-browser JA3/JA4 TLS fingerprint. CDNs that score the client's TLS fingerprint (Cloudflare bot management on Discord's `remote-auth-gateway.discord.gg`, some Akamai/Fastly endpoints) reject the connection. The existing `directWebSockets` workaround lets the browser connect directly but sends the proxy's origin as `Origin`, which Discord also rejects.

## Solution

Add a Wisp v2 protocol endpoint to dynamo's server that opens raw TCP connections. On the client side, Epoxy (Rust/WASM) runs in a SharedWorker and handles TLS with a browser-like fingerprint, speaking Wisp to the server. The server never touches TLS — it just pipes TCP bytes.

## Architecture

```
Page JS: new WebSocket('wss://remote-auth-gateway.discord.gg')
  |
  v
net.js wrapper: detects conduit is active
  |
  v
Conduit SharedWorker: holds one EpoxyClient, shared across all tabs
  |
  v
Epoxy WASM: TLS handshake with browser-like JA3 fingerprint
  |
  v
Wisp v2 over WebSocket to /dynamo/c
  |
  v
server/wisp.js: CONNECT -> raw TCP socket to target host:port
  |
  v
DATA packets relay raw bytes (TLS-encrypted by Epoxy) <-> TCP socket
```

HTTP fetch follows the same path through the service worker's `dynamoTransport` hook.

**Opt-in:** conduit is off by default. Enable with `new Dynamo({ transport: 'conduit', conduit: { wasm: '/epoxy/epoxy.wasm' } })`. When off, dynamo works exactly as before (37KB, no WASM). `@mercuryworkshop/epoxy-tls` is an optional peer dependency.

**Fallback:** if the SharedWorker or Epoxy fails to load, fall back to the existing relay transport silently.

## Server: Wisp v2 endpoint

**New file: `server/wisp.js`**

Accepts WebSocket upgrades at `/dynamo/c` using the existing `acceptWebSocket` from `mux.js`.

### Packet format

5-byte header: `[type u8][stream_id u32 LE][payload]`

| Type | Code | Direction | Payload |
|------|------|-----------|---------|
| CONNECT | 0x01 | client → server | stream_type(u8) + port(u16 LE) + hostname(utf8) |
| DATA | 0x02 | both | raw bytes |
| CONTINUE | 0x03 | server → client | buffer_remaining(u32 LE) |
| CLOSE | 0x04 | both | reason(u8) |
| INFO | 0x05 | both (stream 0) | major(u8) + minor(u8) + extensions |

### v2 handshake

1. Server sends INFO on stream 0 (version 2.0, extensions: UDP off)
2. Client sends INFO on stream 0
3. Server sends CONTINUE on stream 0 with initial window (128)

If the client's first packet is CONTINUE (not INFO), the connection is v1.

### Stream lifecycle

1. Client sends CONNECT with `(stream_type=0x01 TCP, port, hostname)`
2. Server resolves hostname via `dns.lookup` (reuses dynamo's existing lookup with private IP blocking)
3. Server opens `net.createConnection()` to resolved address
4. Server sends CONTINUE once TCP connects (stream confirmation)
5. DATA packets relay bidirectionally
6. Either side sends CLOSE to tear down; TCP errors/EOF produce CLOSE with the appropriate reason

### Flow control

- Initial window: 128 packets
- Server sends CONTINUE with `buffer_remaining` as the client drains packets
- Backpressure: if the TCP socket's write buffer fills, pause reading from the Wisp WebSocket until it drains

### Security

Reuses dynamo's existing guards:

- `isPrivate()` check on resolved IPs (unless `allowPrivate` is set)
- `opts.filter(url, req)` callback applied to each CONNECT
- `opts.timeout` for TCP connect timeout
- Max streams per connection: 2048
- Hostname validation: non-empty, at most 255 bytes, no numeric IP tricks

### Close reasons

| Code | Meaning |
|------|---------|
| 0x02 | Voluntary (remote EOF) |
| 0x03 | Network error |
| 0x42 | Unreachable (DNS failure) |
| 0x43 | No response (connect timeout) |
| 0x44 | Connection refused |
| 0x48 | Blocked by policy |

### Integration point

`server/index.js`'s `upgrade()` function gets a new branch:

```js
if (u === `${base}c` || u.startsWith(`${base}c?`)) {
    const ws = acceptWebSocket(req, socket);
    if (ws) serveWisp(ws, { lookup, filter: opts.filter, allowPrivate, timeout });
    return true;
}
```

## Client: Conduit transport

Three new files under `src/conduit/`.

### `src/conduit/worker.js` — SharedWorker

Holds the single EpoxyClient instance shared across all tabs. Boot sequence:

1. Import and init `@mercuryworkshop/epoxy-tls` with the WASM path from config
2. Create `EpoxyClient(wispUrl, options)` with `wisp_v2: true`
3. Listen for MessagePort connections from pages and the service worker

Message protocol over MessagePort:

**HTTP requests:**
- Request: `{ type: 'fetch', id, url, method, headers, body }`
- Response: `{ type: 'fetch-res', id, status, statusText, headers, body }`

**WebSocket lifecycle:**
- Open: `{ type: 'ws-open', id, url, protocols, headers }` → worker calls `client.connect_websocket()`
- Events: `{ type: 'ws-event', id, event: 'open'|'message'|'close'|'error', ... }`
- Send: `{ type: 'ws-send', id, data }`
- Close: `{ type: 'ws-close', id, code, reason }`

Each WebSocket gets a unique `id` for multiplexing over one port.

### `src/conduit/index.js` — service worker transport

Implements dynamo's `dynamoTransport` interface:

```js
{
    async request(url, { method, keyed, loose, body, cache, signal }) {
        // post to SharedWorker via MessagePort, await response
        // return { status, statusText, headers: [[k,v]], body, arrayBuffer() }
    }
}
```

Connected to the SharedWorker via a MessagePort transferred from the host page.

### `src/conduit/bridge.js` — page-side WebSocket bridge

Loaded in the page context alongside `client.js`. Connects to the same SharedWorker. Exposes:

```js
env.conduit = {
    createWebSocket(url, protocols, headers)
    // returns a WebSocket-like EventTarget backed by SharedWorker's EpoxyWebSocket
};
```

The returned object mimics the native WebSocket API (readyState, send, close, event dispatching).

## Existing file changes

### `src/client/net.js`

In the WebSocket constructor wrapper, before the relay path:

```js
if (env.conduit) {
    const ws = env.conduit.createWebSocket(u.href, protocols, {
        'User-Agent': win.navigator.userAgent,
        'Origin': env.origin(),
        'Cookie': cookie,
    });
    urls.set(ws, u.href);
    return ws;
}
```

The `direct` list check stays above this. The relay path becomes the else branch.

### `src/host/index.js`

When `transport: 'conduit'` is set:

1. Start the SharedWorker (`dist/conduit-worker.js`)
2. Pass config (WASM path, Wisp URL) to it
3. Wait for the worker's `ready` message before resolving `dy.ready`
4. Transfer a MessagePort to the service worker via `navigator.serviceWorker.controller.postMessage`
5. Set `conduit` in the client config so `net.js` picks it up

### `src/sw/index.js`

Listen for the MessagePort from the host page. When received, replace the default HTTP transport with the conduit transport.

### `build.js`

Two new esbuild entry points (built separately, not in main bundle):

- `dist/conduit-worker.js` from `src/conduit/worker.js`
- `dist/conduit-bridge.js` from `src/conduit/bridge.js`

The SW transport adapter (`src/conduit/index.js`) is statically imported into `src/sw/index.js` and bundled into `dist/sw.js`.

### `server/index.js`

- Import `serveWisp` from `./wisp.js`
- Add `/dynamo/c` upgrade handler
- Serve conduit dist files as static assets

### `package.json`

```json
"peerDependencies": {
    "@mercuryworkshop/epoxy-tls": ">=2.1.0"
},
"peerDependenciesMeta": {
    "@mercuryworkshop/epoxy-tls": { "optional": true }
}
```

## Unchanged files

The entire rewriting engine, codec, relay, mux, and upstream modules are untouched: `url.js`, `html.js`, `js.js`, `cookie.js`, `rewrite.js`, `mux.js`, `upstream.js`, `dom.js`, `location.js`, `storage.js`, `blob.js`, `misc.js`, `core.js`.

## Testing

### Unit tests (`test/wisp.test.js`)

- Packet serialization/deserialization roundtrips for all 5 types
- INFO handshake sequence
- CONNECT with private IP → CLOSE reason 0x48
- CONNECT with valid host → stream opens, DATA flows both ways
- Flow control: window enforcement, CONTINUE after drain
- Max streams (2048) enforcement
- Hostname validation edge cases
- TCP error/EOF → correct CLOSE reason codes
- Multiple concurrent streams

### Integration test (`test/conduit.test.js`)

- Start dynamo server with the Wisp endpoint
- Connect a raw WebSocket, speak Wisp v2 manually, verify TCP relay (echo server)
- Verify `filter` callback applies to Wisp CONNECT
- Verify `allowPrivate: false` blocks loopback through Wisp

### Manual verification

- Run demo with `transport: 'conduit'`
- Open Discord login, verify QR code WebSocket connects
- Compare with relay path to confirm fingerprint fix
