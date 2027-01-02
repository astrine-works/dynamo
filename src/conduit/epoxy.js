// Conduit over epoxy-tls (rustls and hyper). `./libcurl.js` gives the worker the
// same two methods.
import { webSocket } from './websocket.js';

// Epoxy 2 keeps an HTTP/1.1 connection pooled after the far end has closed it,
// and sends nothing for the next request it gives that connection, which then
// waits a minute and fails. The wisp socket says which host lost a connection:
// that host's next request gets a client of its own, with an empty pool.
const stale = new Set(); // host:port
// streams being opened for WebSockets: no pool holds those, so their closing
// says nothing about one
const sockets = new Map(); // host:port -> how many
const own = new Map(); // host:port -> client

function watchStreams() {
	const [CONNECT, CLOSE] = [1, 4];
	const view = (d) => (ArrayBuffer.isView(d) ? new DataView(d.buffer, d.byteOffset, d.byteLength) : new DataView(d));
	const utf8 = new TextDecoder();
	self.WebSocket = class extends self.WebSocket {
		#hosts = new Map(); // stream id -> host:port

		// Epoxy drops what a stream still has queued when it learns the stream
		// is closed, cutting short every body that ends with its connection (and
		// calling it whole). It learns after the queued data has been read.
		set onmessage(handle) {
			super.onmessage =
				handle &&
				((e) => {
					const { data } = e;
					if (data instanceof ArrayBuffer && data.byteLength >= 5 && view(data).getUint8(0) === CLOSE && view(data).getUint32(1, true) !== 0) setTimeout(() => handle.call(this, e), 0);
					else handle.call(this, e);
				});
		}

		constructor(...args) {
			super(...args);
			this.addEventListener('message', ({ data }) => {
				if (!(data instanceof ArrayBuffer) || data.byteLength < 5 || view(data).getUint8(0) !== CLOSE) return;
				const id = view(data).getUint32(1, true);
				const host = this.#hosts.get(id);
				if (this.#hosts.delete(id)) stale.add(host);
			});
		}

		send(data) {
			if (typeof data !== 'string') {
				const v = view(data);
				const type = v.getUint8(0);
				// CONNECT: type, stream id, stream type, port, hostname
				if (type === CONNECT) {
					const host = `${utf8.decode(new Uint8Array(v.buffer, v.byteOffset + 8, v.byteLength - 8))}:${v.getUint16(6, true)}`;
					const opening = sockets.get(host);
					if (!opening) this.#hosts.set(v.getUint32(1, true), host);
					else if (opening === 1) sockets.delete(host);
					else sockets.set(host, opening - 1);
				} else if (type === CLOSE) this.#hosts.delete(v.getUint32(1, true));
			}
			super.send(data);
		}
	};
}

let watching = false;

export async function loadEpoxy({ module, wisp }) {
	const epoxy = await import(module || '@mercuryworkshop/epoxy-tls/epoxy-bundled');
	await epoxy.default();
	if (!watching) watchStreams();
	watching = true;
	// (loaded again for another Wisp URL: no client of the old one is kept)
	own.clear();
	stale.clear();
	const connect = () => {
		const opts = new epoxy.EpoxyClientOptions();
		opts.wisp_v2 = true;
		if (typeof navigator !== 'undefined') opts.user_agent = navigator.userAgent;
		return new epoxy.EpoxyClient(wisp, opts);
	};
	const client = connect();

	function clientFor(url) {
		const u = new URL(url);
		const host = `${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || (u.protocol === 'http:' || u.protocol === 'ws:' ? 80 : 443)}`;
		if (stale.delete(host)) {
			// (the one it had is collected once nothing is running on it)
			own.delete(host);
			own.set(host, connect());
			// each holds a socket: the oldest goes, and its host starts over
			if (own.size > 32) {
				const [oldest] = own.keys();
				own.delete(oldest);
				stale.add(oldest);
			}
		}
		return own.get(host) ?? client;
	}

	return {
		async fetch(url, { method, headers, body }) {
			const res = await clientFor(url).fetch(url, { method, headers, body, redirect: 'manual' });
			// a Response built in JS drops Set-Cookie (a forbidden response
			// header); epoxy keeps every header, repeated ones as arrays, on
			// rawHeaders
			const list = [];
			if (res.rawHeaders) {
				for (const [k, v] of Object.entries(res.rawHeaders)) {
					if (Array.isArray(v)) for (const x of v) list.push([k, String(x)]);
					else list.push([k, String(v)]);
				}
			} else for (const [k, v] of res.headers) list.push([k, v]);
			return { status: res.status, statusText: res.statusText || '', headers: list, body: res.body };
		},
		// (TLS or TCP from Epoxy, the WebSocket protocol from ./websocket.js)
		async socket(url, protocols, headers, on) {
			const u = new URL(url);
			const secure = u.protocol === 'wss:';
			const target = `${u.hostname}:${u.port || (secure ? 443 : 80)}`;
			const host = `${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || (secure ? 443 : 80)}`;
			sockets.set(host, (sockets.get(host) ?? 0) + 1);
			const stream = await (secure ? client.connect_tls(target) : client.connect_tcp(target));
			return webSocket(stream, u, protocols, headers, on);
		},
	};
}
