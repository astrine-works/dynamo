// Conduit service worker transport: wraps the SharedWorker's MessagePort
// into the same { request(url, init) } interface that sw/transport.js uses.
//
// Dynamically imported by sw/index.js when the host sends a conduit port.

export function createConduitTransport(port) {
	let nextId = 1;
	const inflight = new Map();

	// id -> { head(msg), ctrl }: ctrl is the body stream's controller once the head is in
	port.onmessage = (e) => {
		const msg = e.data;
		const f = inflight.get(msg.id);
		if (!f) return;
		switch (msg.type) {
			case 'fetch-res':
				f.head(msg);
				break;
			case 'fetch-chunk':
				f.ctrl.enqueue(new Uint8Array(msg.chunk));
				break;
			case 'fetch-end':
				inflight.delete(msg.id);
				f.ctrl.close();
				break;
			case 'fetch-error':
				inflight.delete(msg.id);
				f.ctrl.error(new Error(msg.error));
				break;
		}
	};

	return {
		async request(url, { method, keyed, loose, body, cache, signal }) {
			const id = nextId++;
			const headers = [...keyed, ...loose];
			return new Promise((resolve, reject) => {
				if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
				const f = {
					ctrl: null,
					head(msg) {
						if (msg.error) {
							inflight.delete(id);
							return reject(new Error(msg.error));
						}
						const stream = new ReadableStream({
							start(c) {
								f.ctrl = c;
							},
							cancel() {
								if (inflight.delete(id)) port.postMessage({ type: 'fetch-cancel', id });
							},
						});
						resolve({
							status: msg.status,
							statusText: msg.statusText,
							headers: msg.headers,
							body: stream,
							arrayBuffer: () => new Response(stream).arrayBuffer(),
						});
					},
				};
				inflight.set(id, f);
				const abort = () => {
					if (!inflight.delete(id)) return;
					port.postMessage({ type: 'fetch-cancel', id });
					const err = new DOMException('aborted', 'AbortError');
					if (f.ctrl) f.ctrl.error(err);
					else reject(err);
				};
				const transfer = body instanceof ArrayBuffer ? [body] : [];
				port.postMessage({ type: 'fetch', id, url, method, headers, body: body ?? null }, transfer);
				signal?.addEventListener('abort', abort, { once: true });
			});
		},
		close() {
			inflight.clear();
		},
	};
}

/**
 * `primary` with `fallback` behind it. Epoxy's HTTP/2 client refuses some
 * servers outright (gemini.google.com answers every request with a
 * PROTOCOL_ERROR it raises itself), and the page should load all the same: a
 * GET or HEAD that primary fails before any response comes back goes to
 * `fallback`, and that origin stays there for a while, so its other requests
 * (and the ones that must not be sent twice) do not pay for a failure first.
 * A request that was cancelled is not a failure.
 */
export function withFallback(primary, fallback, { ttl = 10 * 60e3, max = 256 } = {}) {
	const avoid = new Map(); // origin -> until (ms)
	return {
		async request(url, init) {
			const origin = new URL(url).origin;
			const until = avoid.get(origin);
			if (until !== undefined) {
				if (until > Date.now()) return fallback.request(url, init);
				avoid.delete(origin);
			}
			try {
				return await primary.request(url, init);
			} catch (err) {
				if (init.signal?.aborted || err?.name === 'AbortError') throw err;
				// a body is sent once: only what can be asked again is
				const again = init.method === 'GET' || init.method === 'HEAD' || init.method === undefined;
				avoid.set(origin, Date.now() + ttl);
				if (avoid.size > max) avoid.delete(avoid.keys().next().value);
				if (!again) throw err;
				return fallback.request(url, init);
			}
		},
		close() {
			primary.close?.();
			fallback.close?.();
		},
	};
}
