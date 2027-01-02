// The service worker's side of the relay (see server/index.js, server/mux.js).
//
// A transport is anything with request(url, init) -> { status, statusText,
// headers: [name, value][], body, arrayBuffer() }; swap it out with
// self.dynamoTransport before the worker's first fetch.
//
// Two channels to the same relay:
//   http  fetch() per request: the browser's HTTP cache does its work, and
//         over HTTP/2 or HTTP/3 it all shares a connection
//   mux   one WebSocket carrying many requests: used when the relay is
//         reached over HTTP/1.1, whose six connections per host a proxied
//         page fills at once
// mode 'auto' (the default) probes the protocol of the first relay fetch.
// Both are sealed (./seal.js).
import { createSeal } from './seal.js';

const te = new TextEncoder();
const td = new TextDecoder();

const decoders = (() => {
	const ok = [];
	for (const [name, format] of [
		['gzip', 'gzip'],
		['deflate', 'deflate'],
		['br', 'brotli'],
		['zstd', 'zstd'],
	]) {
		try {
			new DecompressionStream(format);
			ok.push([name, format]);
		} catch {}
	}
	return new Map(ok);
})();
const acceptEncoding = [...decoders.keys()].join(', ') || 'identity';

// the body as the page is to read it: what the site compressed, decompressed
// here, with the headers that described the compressed form gone
function decoded(headers, stream) {
	const ce = headers.find(([k]) => k.toLowerCase() === 'content-encoding')?.[1]?.trim().toLowerCase();
	const format = ce && decoders.get(ce);
	if (!format) return [headers, stream];
	return [headers.filter(([k]) => !/^content-(?:encoding|length)$/i.test(k)), stream.pipeThrough(new DecompressionStream(format))];
}

/**
 * @param {{ relay: string, mux?: string, mode?: string, key?: () => string, seal?: ReturnType<typeof createSeal> }} o
 *   `key`: a secret the relay's responses vary on; `seal`: the session with the
 *   server (its public key is next to the relay)
 */
export function createTransport({ relay, mux: muxUrl, mode = 'auto', key, seal = createSeal({ url: relay.replace(/r$/, 'k') }) }) {
	if (globalThis.dynamoTransport) return globalThis.dynamoTransport;
	let useMux = mode === 'mux';
	let probed = mode !== 'auto';
	let inflight = 0;
	let mux = null;

	async function viaHttp(url, init, again = false) {
		const { method, keyed, loose, body, cache, signal } = init;
		const session = await seal.session();
		const [target, dy, dyn, sealed] = await Promise.all([
			session.sealText(url, 'u'),
			session.sealText(JSON.stringify(keyed), 'h'),
			session.sealText(JSON.stringify([...loose, ['accept-encoding', acceptEncoding]]), 'n'),
			method === 'GET' || method === 'HEAD' ? undefined : session.seal(body ? new Uint8Array(body) : new Uint8Array(0)),
		]);
		inflight++;
		let r;
		try {
			r = await fetch(`${relay}?u=${target}`, {
				method,
				headers: { 'x-dy-s': session.id, 'x-dy': dy, 'x-dy-n': dyn, ...(key ? { 'x-dy-k': key() } : {}) },
				body: sealed,
				cache: cache || 'default',
				signal,
				redirect: 'manual',
				credentials: 'omit',
				mode: 'same-origin',
			});
		} finally {
			inflight--;
		}
		if (!probed) {
			probed = true;
			probe();
		}
		const error = r.headers.get('x-dy-error');
		if (error !== null) {
			// (the server has restarted with a new key: nothing was sent on)
			if (error !== 'key' || again) throw new Error(error);
			await seal.forget(session);
			return viaHttp(url, init, true);
		}
		const raw = r.headers.get('x-dy-h');
		let headers = [];
		let out = r.body;
		let statusText = r.statusText;
		if (raw !== null) {
			headers = JSON.parse(await session.openText(raw, 'h'));
			const st = r.headers.get('x-dy-st');
			if (st !== null) statusText = await session.openText(st, 't');
			if (out && method !== 'HEAD') [headers, out] = decoded(headers, out.pipeThrough(session.body()));
		} else {
			// (not the relay's own answer: something in front of it spoke)
			for (const [k, v] of r.headers) if (!k.startsWith('x-dy')) headers.push([k, v]);
		}
		return {
			status: Number(r.headers.get('x-dy-status')) || r.status,
			statusText,
			headers,
			body: out,
			arrayBuffer: () => new Response(out).arrayBuffer(),
		};
	}

	function probe() {
		try {
			const e = performance.getEntriesByType('resource').find((x) => x.name.startsWith(relay));
			if (e && e.nextHopProtocol === 'http/1.1' && muxUrl) useMux = true;
			performance.clearResourceTimings();
		} catch {}
	}

	return {
		async request(url, init) {
			// over HTTP/1.1: plain fetches while there is room (they can be
			// cached), the shared socket beyond that
			if (useMux && (inflight >= 4 || init.method !== 'GET' || init.cache === 'no-store')) {
				mux ??= new Mux(muxUrl, seal);
				try {
					return await mux.request(url, init);
				} catch (e) {
					if (!e.unsent && (!e.retry || (init.method !== 'GET' && init.method !== 'HEAD'))) throw e;
				}
			}
			return viaHttp(url, init);
		},
		close() {
			mux?.ws?.close();
		},
	};
}

class Mux {
	constructor(url, seal) {
		this.url = url;
		this.seal = seal;
		this.session = null;
		// frames are sealed and opened side by side, and go on in the order they came
		this.sending = Promise.resolve();
		this.receiving = Promise.resolve();
		this.ws = null;
		this.opening = null;
		this.next = 1;
		this.streams = new Map();
	}

	open() {
		if (this.ws && this.ws.readyState === 1) return Promise.resolve(this.ws);
		if (this.opening) return this.opening;
		this.opening = this.connect();
		this.opening.catch(() => (this.opening = null));
		return this.opening;
	}

	async connect() {
		const session = await this.seal.session().catch((e) => {
			throw Object.assign(e, { retry: true });
		});
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(`${this.url}?k=${session.id}`);
			ws.binaryType = 'arraybuffer';
			ws.onopen = () => {
				this.ws = ws;
				this.session = session;
				this.opening = null;
				resolve(ws);
			};
			ws.onerror = () => {
				this.opening = null;
				const e = new Error('mux unavailable');
				e.retry = true;
				reject(e);
			};
			ws.onclose = (e) => {
				if (this.ws === ws) this.ws = null;
				// (4001: the server has a new key, and read nothing sent under this one)
				const unsent = e.code === 4001;
				if (unsent) this.seal.forget(session);
				for (const s of this.streams.values()) s.fail(Object.assign(new Error('mux closed'), { retry: !s.started, unsent: unsent && !s.started }));
				this.streams.clear();
			};
			ws.onmessage = (e) => {
				const b = new Uint8Array(e.data);
				if (b.length < 5) return;
				const opened = b.length === 5 ? Promise.resolve(b.subarray(5)) : session.open(b.subarray(5), b.subarray(0, 5));
				opened.catch(() => {});
				this.receiving = this.receiving.then(async () => this.message(b, await opened)).catch(() => ws.close());
			};
		});
	}

	frame(type, id, payload) {
		const p = typeof payload === 'string' ? te.encode(payload) : (payload ?? new Uint8Array(0));
		const { ws, session } = this;
		const head = new Uint8Array(5);
		head[0] = type;
		new DataView(head.buffer).setUint32(1, id);
		const sealing = p.length ? session.seal(p, head) : Promise.resolve(p);
		sealing.catch(() => {});
		this.sending = this.sending
			.then(async () => {
				const sealed = await sealing;
				const b = new Uint8Array(5 + sealed.length);
				b.set(head);
				b.set(sealed, 5);
				if (ws.readyState === 1) ws.send(b);
			})
			.catch(() => ws.close());
	}

	message(b, payload) {
		const type = b[0];
		const id = new DataView(b.buffer, b.byteOffset).getUint32(1);
		const s = this.streams.get(id);
		if (!s) return;
		if (type === 4) s.head(JSON.parse(td.decode(payload)));
		else if (type === 5) s.data(payload);
		else if (type === 6) {
			this.streams.delete(id);
			s.end();
		} else if (type === 7) {
			this.streams.delete(id);
			s.fail(new Error(JSON.parse(td.decode(payload)).e));
		}
	}

	async request(url, { method, keyed, loose, body, signal }) {
		const ws = await this.open();
		const id = this.next++;
		if (this.next > 0xfffffff0) this.next = 1;
		return new Promise((resolve, reject) => {
			let ctrl;
			const stream = new ReadableStream({
				start(c) {
					ctrl = c;
				},
				cancel: () => {
					signal?.removeEventListener('abort', abort);
					if (this.streams.delete(id) && ws.readyState === 1) this.frame(8, id);
				},
			});
			const abort = () => {
				if (this.streams.delete(id) && ws.readyState === 1) this.frame(8, id);
				s.fail(new DOMException('aborted', 'AbortError'));
			};
			const s = {
				started: false,
				head: (h) => {
					s.started = true;
					const [headers, out] = decoded(h.h, stream);
					resolve({
						status: h.s,
						statusText: h.t,
						headers,
						body: out,
						arrayBuffer: () => new Response(out).arrayBuffer(),
					});
				},
				data: (p) => ctrl.enqueue(p),
				end: () => {
					signal?.removeEventListener('abort', abort);
					ctrl.close();
				},
				fail: (e) => {
					signal?.removeEventListener('abort', abort);
					if (!s.started) reject(e);
					else ctrl.error(e);
				},
			};
			this.streams.set(id, s);
			signal?.addEventListener('abort', abort);
			this.frame(1, id, JSON.stringify({ u: url, m: method, h: keyed.concat(loose), ae: acceptEncoding }));
			if (body && body.byteLength) {
				const bytes = new Uint8Array(body);
				for (let o = 0; o < bytes.length; o += 1 << 20) this.frame(2, id, bytes.subarray(o, o + (1 << 20)));
			}
			this.frame(3, id);
		});
	}
}
