// The service worker's side of the relay protocol (see server/index.js).
// A transport is anything with request(url, init) -> { status, statusText,
// headers: [name, value][], body, arrayBuffer() }; swap it out with
// self.dynamoTransport before the worker's first fetch.

const enc = (list) => encodeURIComponent(JSON.stringify(list));

export function createTransport({ relay }) {
	if (self.dynamoTransport) return self.dynamoTransport;
	return {
		async request(url, { method, keyed, loose, body, cache, signal }) {
			const r = await fetch(`${relay}?u=${encodeURIComponent(url)}`, {
				method,
				headers: { 'x-dy': enc(keyed), 'x-dy-n': enc(loose) },
				body,
				cache: cache || 'default',
				signal,
				redirect: 'manual',
				credentials: 'omit',
				mode: 'same-origin',
			});
			const error = r.headers.get('x-dy-error');
			if (error !== null) throw new Error(error);
			const raw = r.headers.get('x-dy-h');
			let headers = [];
			if (raw !== null) {
				try {
					headers = JSON.parse(decodeURIComponent(raw));
				} catch {}
			} else {
				for (const [k, v] of r.headers) if (!k.startsWith('x-dy')) headers.push([k, v]);
			}
			const st = r.headers.get('x-dy-st');
			return {
				status: Number(r.headers.get('x-dy-status')) || r.status,
				statusText: st !== null ? decodeURIComponent(st) : r.statusText,
				headers,
				body: r.body,
				arrayBuffer: () => r.arrayBuffer(),
			};
		},
	};
}
