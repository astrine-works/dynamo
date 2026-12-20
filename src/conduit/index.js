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
