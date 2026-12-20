// Conduit SharedWorker: holds the EpoxyClient (Rust/WASM) and proxies
// fetch and WebSocket requests from the service worker and page bridge.
//
// Started as: new SharedWorker('conduit-worker.js', { type: 'module', name: 'dynamo-conduit' })
// All pages and the SW share one EpoxyClient instance through this worker.

let client = null;
let epoxyModule = null;
let ready = false;
let initPromise = null;
const pending = [];

async function init(config) {
	const epoxy = await import(config.module || '@mercuryworkshop/epoxy-tls/epoxy-bundled');
	await epoxy.default();
	epoxyModule = epoxy;
	const opts = new epoxy.EpoxyClientOptions();
	opts.wisp_v2 = true;
	if (typeof navigator !== 'undefined') opts.user_agent = navigator.userAgent;
	client = new epoxy.EpoxyClient(config.wisp, opts);
	ready = true;
	for (const fn of pending) fn();
	pending.length = 0;
}

function whenReady(fn) {
	if (ready) fn();
	else pending.push(fn);
}

// response bodies being streamed to a port, by request id: cancel() them
const portFetches = new WeakMap();
function getFetches(port) {
	let m = portFetches.get(port);
	if (!m) { m = new Map(); portFetches.set(port, m); }
	return m;
}

const portSockets = new WeakMap();
function getSockets(port) {
	let m = portSockets.get(port);
	if (!m) { m = new Map(); portSockets.set(port, m); }
	return m;
}

function handleMessage(port, msg) {
	if (msg.type === 'init') {
		if (!initPromise) {
			initPromise = init(msg.config).catch((e) => {
				initPromise = null;
				port.postMessage({ type: 'error', error: String(e) });
			});
		}
		whenReady(() => port.postMessage({ type: 'ready' }));
		return;
	}

	if (msg.type === 'port') {
		const incoming = msg.port;
		incoming.onmessage = (ev) => handleMessage(incoming, ev.data);
		incoming.start?.();
		return;
	}

	if (msg.type === 'fetch') {
		whenReady(async () => {
			const id = msg.id;
			const fetches = getFetches(port);
			let sent = false;
			try {
				const headers = {};
				if (msg.headers) for (const [k, v] of msg.headers) headers[k] = v;
				const res = await client.fetch(msg.url, {
					method: msg.method || 'GET',
					headers,
					body: msg.body ?? undefined,
					redirect: 'manual',
				});
				// a Response built in JS drops Set-Cookie (a forbidden response
				// header); epoxy keeps every header, repeated ones as arrays, on
				// rawHeaders
				const resHeaders = [];
				if (res.rawHeaders) {
					for (const [k, v] of Object.entries(res.rawHeaders)) {
						if (Array.isArray(v)) for (const x of v) resHeaders.push([k, String(x)]);
						else resHeaders.push([k, String(v)]);
					}
				} else for (const [k, v] of res.headers) resHeaders.push([k, v]);
				// the head goes out now and the body as it arrives: a stream
				// (server-sent events, a chat reply) is usable while it runs
				const reader = res.body ? res.body.getReader() : null;
				if (reader) fetches.set(id, reader);
				port.postMessage({ type: 'fetch-res', id, status: res.status, statusText: res.statusText || '', headers: resHeaders });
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
				// a cancelled stream is not an error anyone is waiting on
				if (fetches.delete(id) || !sent) port.postMessage({ type: sent ? 'fetch-error' : 'fetch-res', id, error: String(e) });
			}
		});
		return;
	}

	if (msg.type === 'fetch-cancel') {
		const reader = getFetches(port).get(msg.id);
		getFetches(port).delete(msg.id);
		reader?.cancel().catch(() => {});
		return;
	}

	if (msg.type === 'ws-open') {
		whenReady(async () => {
			const id = msg.id;
			try {
				const handlers = new epoxyModule.EpoxyHandlers(
					() => port.postMessage({ type: 'ws-event', id, event: 'open' }),
					(code, reason) => {
						getSockets(port).delete(id);
						port.postMessage({ type: 'ws-event', id, event: 'close', code, reason });
					},
					(err) => port.postMessage({ type: 'ws-event', id, event: 'error', error: String(err) }),
					(data) => {
						// epoxy hands binary frames over as a Uint8Array: a page gets
						// bytes, as a WebSocket gives them, not a view onto epoxy's memory
						if (ArrayBuffer.isView(data)) {
							const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
							const buf = whole ? data.buffer : data.slice().buffer;
							port.postMessage({ type: 'ws-event', id, event: 'message', data: buf }, [buf]);
						} else if (data instanceof ArrayBuffer) port.postMessage({ type: 'ws-event', id, event: 'message', data }, [data]);
						else port.postMessage({ type: 'ws-event', id, event: 'message', data });
					},
				);
				const headers = {};
				if (msg.headers) for (const [k, v] of Object.entries(msg.headers)) headers[k] = v;
				const ws = await client.connect_websocket(handlers, msg.url, msg.protocols || [], headers);
				getSockets(port).set(id, ws);
			} catch (e) {
				port.postMessage({ type: 'ws-event', id, event: 'error', error: String(e) });
				port.postMessage({ type: 'ws-event', id, event: 'close', code: 1006, reason: String(e) });
			}
		});
		return;
	}

	if (msg.type === 'ws-send') {
		const ws = getSockets(port).get(msg.id);
		if (ws) ws.send(msg.data);
		return;
	}

	if (msg.type === 'ws-close') {
		const ws = getSockets(port).get(msg.id);
		if (ws) ws.close(msg.code ?? 1000, msg.reason ?? '');
		return;
	}
}

self.onconnect = (e) => {
	const port = e.ports[0];
	port.onmessage = (ev) => handleMessage(port, ev.data);
	port.start();
};
