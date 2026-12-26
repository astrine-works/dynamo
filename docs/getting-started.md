# Getting started

## Requirements

- **Node 18 or newer** for the server. The default [conduit](transports.md) transport needs
  **Node 20.6 or newer**; on older versions requests go through the relay.
- **A browser with service workers**: the build targets Chrome 110, Firefox 115 and Safari 16.
- **A secure context**: `https://`, or `http://localhost` while developing. Browsers refuse to
  register a service worker anywhere else, so `http://192.168.1.20:8080` will not work.

## Install

From npm:

```sh
npm install dynamo-proxy
```

Or from source:

```sh
git clone https://github.com/x8rr/dynamo
cd dynamo
npm install
npm run build     # writes dist/
npm run demo      # http://localhost:8080/
```

The demo is a small browser UI around the whole engine. `demo/server.js` takes a port as its first
argument (or `PORT`). Open it with `?client=libcurl` to use [libcurl.js](transports.md#libcurljs)
instead of Epoxy. It also reads two environment variables:

| Variable | Effect |
|---|---|
| `DY_ALLOW_PRIVATE=1` | let pages reach localhost and your LAN |
| `DY_IMPERSONATE=0` | do not use curl-impersonate even if it is installed |

## A minimal proxy

The server hands dynamo every request and upgrade first, and serves your own page otherwise:

```js
// server.js
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';

const dy = dynamo();

createServer((req, res) => {
	if (dy.handle(req, res)) return; // everything under /dynamo/
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end(page);
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(8080);

const page = `<!doctype html>
<script src="/dynamo/host.js"></script>
<iframe id="view" style="width:100%;height:90vh"></iframe>
<script>
	const dy = new Dynamo();
	const frame = dy.frame(document.getElementById('view'));
	dy.ready.then(() => frame.go('https://example.com'));
</script>`;
```

```sh
node server.js    # http://localhost:8080/
```

> **Do not skip the `upgrade` handler.** WebSockets, the default transport and the relay's
> multiplexed channel all arrive as upgrades. Without it, pages load and then hang or fail in odd ways.

## With Express

```js
import express from 'express';
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';

const app = express();
const dy = dynamo();

app.use(dy.middleware); // at the root, and BEFORE any body parser
app.use(express.json());
app.get('/', (req, res) => res.sendFile('index.html', { root: 'public' }));

createServer(app)
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(8080);
```

Two things matter here:

- Mount at the root. To serve dynamo elsewhere, change [`base`](server.md#base), not the mount path.
- Mount it before `express.json()`, `express.urlencoded()` and friends. The relay streams request
  bodies itself; a parser that runs first consumes them, and every proxied `POST` arrives empty.

`examples/express.mjs` is a runnable version. [`examples/`](https://github.com/x8rr/dynamo/tree/master/examples) also has plain HTML,
React, Vue, Svelte, Next.js, Fastify, Koa and Hono.

## Next

- [Page API](page-api.md): navigation, events, search, options.
- [Deployment](deployment.md): **read this before putting it on the internet.** Without access
  control, anyone who can reach the server can use it as a proxy.
