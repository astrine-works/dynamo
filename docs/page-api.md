# Page API

The **host page** is your page: the one with the address bar and the iframe. It loads dynamo's host
script, which registers the service worker and gives you a `Dynamo` class.

```html
<script src="/dynamo/host.js"></script>
```

Or as a module:

```js
import { Dynamo } from '/dynamo/host.mjs';
```

The host page must be on the same origin as the dynamo server.

## `new Dynamo(options)`

```js
const dy = new Dynamo({ codec: 'xor', search: 'https://www.google.com/search?q=%s' });
await dy.ready;
```

| Option | Default | Description |
|---|---|---|
| `base` | `'/dynamo/'` | The URL directory dynamo is served from. Must match the server's `base`. |
| `codec` | `'plain'` | How the real origin appears in proxied URLs: `'plain'` or `'xor'`. See [URLs](#proxied-urls). |
| `search` | DuckDuckGo | Where `resolve()` sends text that is not a URL. `%s` is replaced by the query. |
| `transport` | `'conduit'` | `'conduit'`, `'auto'`, `'http'` or `'mux'`. See [Transports](transports.md). |
| `conduit` | Epoxy, own server | `{ client, wisp, module, fallback }`: `'epoxy'` or [`'libcurl'`](transports.md#libcurljs), another Wisp server URL, another URL for the client's module; `fallback: false` [never uses the relay](transports.md#conduit). |
| `directWebSockets` | `[]` | Hosts whose WebSockets the browser opens itself. See [WebSockets](transports.md#websockets). |
| `webrtc` | built-in TURN | `{ iceServers }` or `{ direct: true }`. See [WebRTC](transports.md#webrtc). |
| `isolation` | `false` | Put every site on an origin of its own. See [site isolation](isolation.md). |
| `debug` | `false` | Report every request the service worker refuses. See [Troubleshooting](troubleshooting.md#debugging). |

Options are passed to the service worker in its script URL, so changing one installs a new worker,
which takes over immediately. One origin has one worker per `base`: two tabs asking for different
options will take the worker from each other. Use one configuration per deployment.

### `dy.ready`

A promise that resolves with the `ServiceWorkerRegistration` once proxied pages can be served. It
rejects where service workers are unavailable (not a secure context, or some private-browsing modes).

```js
dy.ready.catch((err) => showBanner(`This browser can't run the proxy: ${err.message}`));
```

### `dy.resolve(input)`

Turns address-bar text into a URL, the way a browser would:

| Input | Result |
|---|---|
| `https://example.com/a` | unchanged |
| `example.com/a`, `localhost:3000` | `https://` added |
| `how do magnets work` | your `search` URL |

### `dy.encode(url)` and `dy.decode(url)`

Convert between real and proxied URLs. `decode` returns `null` for something that is not proxied.

```js
dy.encode('https://example.com/a?b#c'); // 'https://your.host/dynamo/~/https:example.com/a?b#c'
dy.decode(location.href);               // null on the host page itself
```

## Frames

```js
const frame = dy.frame(document.querySelector('iframe'));
```

| Member | Description |
|---|---|
| `frame.go(input)` | Navigate to a URL or search (`input` goes through `resolve()`). |
| `frame.url` | The real URL now showing, or `null`. |
| `frame.back()`, `frame.forward()`, `frame.reload()` | As in a browser. |
| `frame.onnavigate(fn)` | Call `fn(url)` on every navigation, including in-page ones (`pushState`). Returns a function that unsubscribes. |
| `frame.element` | The iframe. |

A complete address bar:

```js
const frame = dy.frame(iframe);
form.addEventListener('submit', (e) => {
	e.preventDefault();
	frame.go(input.value);
});
frame.onnavigate((url) => (input.value = url));
back.onclick = () => frame.back();
reload.onclick = () => frame.reload();
```

If you give the iframe a `sandbox` attribute, it needs at least `allow-scripts allow-same-origin`,
or the service worker does not control it.

## Proxied URLs

Only the **origin** is encoded. Path, query and fragment stay as the site wrote them, which is why
relative links resolve without any rewriting:

| Codec | `https://example.com/docs/a?x=1` becomes |
|---|---|
| `plain` | `/dynamo/~/https:example.com/docs/a?x=1` |
| `xor` | `/dynamo/~/x<encoded origin>/docs/a?x=1` |

`xor` is obfuscation, not encryption. It keeps host names out of casual view (address bars, basic
log filters); it protects nothing from anyone who looks.

Opening a proxied URL directly in a tab works too: the server installs the worker and reloads.
