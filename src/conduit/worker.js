// Conduit SharedWorker: holds the TLS client (Epoxy or libcurl.js, both WASM) and
// proxies fetch and WebSocket requests from the service worker and page bridge.
//
// Started as: new SharedWorker('conduit-worker.js', { type: 'module', name: 'dynamo-conduit-…' })
// All pages and the SW share one client instance through this worker.
import { loadEpoxy } from './epoxy.js';
import { loadLibcurl } from './libcurl.js';

let client = null;
// resolves once the client is loaded; a failed start is tried again by the next init
let starting = null;
// what the pages' inits said, and the Wisp URL a host page has said since
// (Dynamo.setWisp), which holds over any page's older one
let config = null;
let wisp = null;

function start(port) {
	const loading = init(wisp === null ? config : { ...config, wisp });
	starting = loading;
	loading.catch((e) => {
		if (starting === loading) starting = null;
		port.postMessage({ type: 'error', error: String(e) });
	});
}

async function init(config) {
	client = await (config.client === 'libcurl' ? loadLibcurl : loadEpoxy)(config);
}

// what a browser's network stack adds to every request, and a service worker
// therefore never sees: a request without it is nobody's browser
const acceptLanguage = (() => {
	const list = typeof navigator !== 'undefined' ? (navigator.languages ?? []) : [];
	const firefox = typeof navigator !== 'undefined' && /\bFirefox\//.test(navigator.userAgent);
	const step = firefox ? 1 / list.length : 0.1;
	return list.map((l, i) => (i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * step).toFixed(1)}`)).join(',');
})();

// a port's requests by id, until they end or are cancelled: null before the
// head is in, then the body's reader
const portFetches = new WeakMap();
function getFetches(port) {
	let m = portFetches.get(port);
	if (!m) { m = new Map(); portFetches.set(port, m); }
	return m;
}

// the service worker's word on a WebSocket about to be opened (the cookie and
// Origin its handshake to that URL carries) and the page's ws-open naming its
// ticket arrive in either order
const grants = new Map(); // ticket -> the word, or the socket waiting for it
function grant(ticket, ws) {
	const held = grants.get(ticket);
	if (typeof held === 'function') return held(ws);
	grants.set(ticket, ws);
	setTimeout(() => grants.delete(ticket), 30e3);
}
function redeem(ticket) {
	const held = grants.get(ticket);
	if (held) {
		grants.delete(ticket);
		return held;
	}
	return new Promise((resolve) => {
		const done = (ws) => {
			clearTimeout(late);
			grants.delete(ticket);
			resolve(ws);
		};
		// (no word: the socket goes without cookies)
		const late = setTimeout(done, 5000, null);
		grants.set(ticket, done);
	});
}

const portSockets = new WeakMap();
function getSockets(port) {
	let m = portSockets.get(port);
	if (!m) { m = new Map(); portSockets.set(port, m); }
	return m;
}

function handleMessage(port, msg) {
	if (msg.type === 'init') {
		if (!starting) {
			config = msg.config;
			start(port);
		}
		return;
	}

	// a new client for the new URL: what is running on the old one finishes there
	if (msg.type === 'wisp') {
		if (msg.wisp === wisp) return;
		wisp = msg.wisp;
		if (config) start(port);
		return;
	}

	if (msg.type === 'ping') {
		port.postMessage({ type: 'pong' });
		return;
	}

	if (msg.type === 'ws-grant') return grant(msg.ticket, msg.ws);

	if (msg.type === 'port') {
		const incoming = msg.port;
		incoming.onmessage = (ev) => handleMessage(incoming, ev.data);
		incoming.start?.();
		return;
	}

	if (msg.type === 'fetch') {
		(async () => {
			const id = msg.id;
			const fetches = getFetches(port);
			fetches.set(id, null);
			let sent = false;
			try {
				await starting;
				if (!fetches.has(id)) return;
				const headers = {};
				if (msg.headers) for (const [k, v] of msg.headers) headers[k] = v;
				if (acceptLanguage) headers['accept-language'] ??= acceptLanguage;
				const res = await client.fetch(msg.url, { method: msg.method || 'GET', headers, body: msg.body ?? undefined });
				// cancelled while the head was on its way: stop the download
				if (!fetches.has(id)) return void res.body?.cancel().catch(() => {});
				// the head goes out now and the body as it arrives: a stream
				// (server-sent events, a chat reply) is usable while it runs
				const reader = res.body ? res.body.getReader() : null;
				fetches.set(id, reader);
				port.postMessage({ type: 'fetch-res', id, status: res.status, statusText: res.statusText, headers: res.headers });
				sent = true;
				while (reader) {
					const { done, value } = await reader.read();
					if (done) break;
					// a view onto a bigger buffer is copied, a whole one moves
					const whole = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength;
					const chunk = whole ? value.buffer : value.slice().buffer;
					port.postMessage({ type: 'fetch-chunk', id, chunk }, [chunk]);
				}
				fetches.delete(id);
				port.postMessage({ type: 'fetch-end', id });
			} catch (e) {
				// a cancelled request is not an error anyone is waiting on
				if (fetches.delete(id)) port.postMessage({ type: sent ? 'fetch-error' : 'fetch-res', id, error: String(e) });
			}
		})();
		return;
	}

	if (msg.type === 'fetch-cancel') {
		const reader = getFetches(port).get(msg.id);
		getFetches(port).delete(msg.id);
		reader?.cancel().catch(() => {});
		return;
	}

	if (msg.type === 'ws-open') {
		(async () => {
			const id = msg.id;
			const sockets = getSockets(port);
			const s = { socket: null, open: false };
			sockets.set(id, s);
			// (once the socket is gone, its events are nobody's)
			const post = (event, rest, transfer) => {
				if (sockets.get(id) === s) port.postMessage({ type: 'ws-event', id, event, ...rest }, transfer);
			};
			const close = (code, reason) => {
				post('close', { code, reason });
				sockets.delete(id);
			};
			try {
				await starting;
				const word = msg.ticket ? await redeem(msg.ticket) : null;
				if (sockets.get(id) !== s) return;
				const headers = {};
				if (msg.headers) for (const [k, v] of Object.entries(msg.headers)) headers[k] = v;
				// the cookies are for the URL the service worker named, sent with
				// the origin it found the page to have
				if (word?.url === msg.url) {
					headers.Origin = word.origin;
					if (word.cookie) headers.Cookie = word.cookie;
				}
				s.socket = await client.socket(msg.url, msg.protocols || [], headers, {
					// (the server's subprotocol, where the client can tell)
					open: (protocol) => {
						s.open = true;
						post('open', { protocol });
					},
					close,
					error: (err) => post('error', { error: String(err) }),
					message: (data) => {
						// binary frames arrive as a Uint8Array: a page gets bytes, as a
						// WebSocket gives them, not a view onto WASM memory
						if (ArrayBuffer.isView(data)) {
							const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
							const buf = whole ? data.buffer : data.slice().buffer;
							post('message', { data: buf }, [buf]);
						} else if (data instanceof ArrayBuffer) post('message', { data }, [data]);
						else post('message', { data });
					},
				});
				// closed while it was connecting
				if (sockets.get(id) !== s) s.socket.close(1000, '');
			} catch (e) {
				post('error', { error: String(e) });
				close(1006, String(e));
			}
		})();
		return;
	}

	if (msg.type === 'ws-send') {
		getSockets(port).get(msg.id)?.socket?.send(msg.data);
		return;
	}

	if (msg.type === 'ws-close') {
		const sockets = getSockets(port);
		const s = sockets.get(msg.id);
		if (!s) return;
		if (s.open) return s.socket?.close(msg.code ?? 1000, msg.reason ?? '');
		// still connecting: the connection fails, as a native WebSocket's does
		sockets.delete(msg.id);
		s.socket?.close(1000, '');
		port.postMessage({ type: 'ws-event', id: msg.id, event: 'error', error: 'closed before the connection was established' });
		port.postMessage({ type: 'ws-event', id: msg.id, event: 'close', code: 1006, reason: '' });
		return;
	}
}

self.onconnect = (e) => {
	const port = e.ports[0];
	port.onmessage = (ev) => handleMessage(port, ev.data);
	port.start();
};
