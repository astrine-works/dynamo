// A private HTTP cache (RFC 9111, the way browsers apply it) in front of a
// transport that has none: what goes through the relay is cached by the
// browser, what goes through conduit is bytes off a socket.
//
// It keeps the server's own bytes in CacheStorage (under a name no proxied
// page's partition reaches), one variant per URL and partition, so rewriting
// happens after it as it does after the network.

import { site } from '../shared/cookie.js';

const KEYS = 'https://dynamo.invalid/h/';
const INDEX = 'https://dynamo.invalid/index';
// statuses that may be kept without being told for how long
const HEURISTIC = new Set([200, 203, 204, 300, 301, 308, 404, 405, 410, 414, 501]);
// a request that asks about a copy of its own, or for part of one, is the server's
const OWN = ['range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range'];
// what a 304 may not change about the body it stands for
const BODY_HEADERS = new Set(['content-length', 'content-encoding', 'content-range', 'content-type', 'transfer-encoding', 'connection']);
// what is the same for whoever asks, unless it says otherwise
const ASSET = /^(?:(?:text|application)\/(?:x-)?(?:javascript|ecmascript)|text\/css|image\/|font\/|audio\/|video\/|application\/(?:wasm|font|x-font|vnd\.ms-fontobject))/i;
const COOKIE = /^set-cookie2?$/i;
const noop = () => {};

function header(list, name) {
	let out = null;
	for (const [k, v] of list) if (k.toLowerCase() === name) out = out === null ? v : `${out}, ${v}`;
	return out;
}

function directives(value) {
	const out = new Map();
	if (value) for (const m of value.matchAll(/([^\s,=]+)(?:\s*=\s*(?:"([^"]*)"|([^\s,]*)))?/g)) out.set(m[1].toLowerCase(), m[2] ?? m[3] ?? '');
	return out;
}
const seconds = (v) => (/^\d+$/.test(v) ? Number(v) : 0);

function requestHeaders({ keyed, loose }) {
	const out = new Map();
	for (const list of [keyed, loose])
		for (const [k, v] of list ?? []) {
			const l = k.toLowerCase();
			out.set(l, out.has(l) ? `${out.get(l)}, ${v}` : v);
		}
	return out;
}

const bare = (url) => url.split('#', 1)[0];
const urlKey = (url) => `${KEYS}${encodeURIComponent(bare(url))}?p=`;
// subresources are kept apart by the site of the page asking, as browsers do
// (the worker marks its navigations; the referrer of one is where it came from)
function keyOf(url, h) {
	let partition = '';
	const referer = !h.has('upgrade-insecure-requests') && h.get('referer');
	if (referer)
		try {
			partition = site(new URL(referer).hostname);
		} catch {}
	return urlKey(url) + encodeURIComponent(partition);
}

/** how old a stored response is and for how long it is good, in seconds */
function freshness({ s, h, q, r }, now) {
	const cc = directives(header(h, 'cache-control'));
	const date = Date.parse(header(h, 'date')) || r;
	const age = Math.max(r - date, seconds(header(h, 'age')) * 1000 + r - q, 0) + now - r;
	let life = 0;
	const expires = header(h, 'expires');
	const modified = Date.parse(header(h, 'last-modified'));
	const never = cc.has('no-cache') || /no-cache/i.test(header(h, 'pragma') ?? '');
	if (never) life = 0;
	else if (cc.has('max-age')) life = seconds(cc.get('max-age'));
	else if (expires !== null) life = (Date.parse(expires) - date) / 1000 || 0;
	else if (s === 301 || s === 308) life = 31536000;
	else if (modified && HEURISTIC.has(s)) life = Math.min((date - modified) / 10000, 86400);
	const stale = age / 1000 - life;
	return {
		fresh: stale < 0,
		immutable: cc.has('immutable'),
		// only assets: a refresh nobody waits for has no one to hand cookies to
		swr: !never && !cc.has('must-revalidate') && stale < seconds(cc.get('stale-while-revalidate')) && ASSET.test(header(h, 'content-type') ?? ''),
	};
}

function storable(status, h) {
	const cc = directives(header(h, 'cache-control'));
	if (cc.has('no-store') || header(h, 'content-range') !== null) return false;
	if ((header(h, 'vary') ?? '').split(',').some((v) => v.trim() === '*')) return false;
	if (/^text\/event-stream/i.test(header(h, 'content-type') ?? '')) return false;
	const explicit = cc.has('max-age') || header(h, 'expires') !== null;
	if (status === 302 || status === 307) return explicit;
	// (what says nothing of its age and can not be asked about is not worth its room)
	return HEURISTIC.has(status) && (explicit || status === 301 || status === 308 || header(h, 'etag') !== null || header(h, 'last-modified') !== null);
}

// the request headers a stored response answers for
function variant(h, req) {
	const cc = directives(header(h, 'cache-control'));
	const names = new Set(['authorization', 'origin']);
	for (const v of (header(h, 'vary') ?? '').split(',')) if (v.trim()) names.add(v.trim().toLowerCase());
	// one login's page or data is not shown to another: only what is declared
	// public, or is an asset and not declared private, crosses a cookie change
	if (cc.has('private') || !(cc.has('public') || cc.has('immutable') || cc.has('s-maxage') || ASSET.test(header(h, 'content-type') ?? ''))) names.add('cookie');
	const out = { v: [...names].map((n) => [n, req.get(n) ?? null]) };
	// (a CORS answer to a request with credentials is no use to one without)
	if (req.has('origin')) out.c = req.has('cookie');
	return out;
}
const answers = (meta, req) => meta.v.every(([n, v]) => (req.get(n) ?? null) === v) && (meta.c === undefined || meta.c === req.has('cookie'));

// CacheStorage with a bound: the sizes, least recently used first, are kept in
// an entry of their own
function createStore(storage, name, max) {
	const index = new Map(); // key -> bytes
	let total = 0;
	let opening = null;
	let timer = 0;

	async function load() {
		const cache = await storage.open(name);
		const saved = await cache.match(INDEX);
		const sizes = saved ? await saved.json() : [];
		const keys = new Set((await cache.keys()).map((r) => r.url));
		for (const [k, n] of sizes) {
			if (!keys.delete(k)) continue;
			index.set(k, n);
			total += n;
		}
		// the worker was stopped before it wrote these down: nothing would ever
		// evict them
		keys.delete(INDEX);
		await Promise.all([...keys].map((k) => cache.delete(k)));
		return cache;
	}
	// (a browser that refuses CacheStorage has no cache)
	const open = () => (opening ??= load().catch(() => null));
	const save = (cache) => {
		timer ||= setTimeout(() => {
			timer = 0;
			cache.put(INDEX, new Response(JSON.stringify([...index]))).catch(noop);
		}, 500);
	};
	const remove = (cache, key) => {
		total -= index.get(key);
		index.delete(key);
		save(cache);
		return cache.delete(key);
	};

	return {
		async get(key) {
			const cache = await open();
			const size = index.get(key);
			if (size === undefined) return null;
			const res = await cache.match(key).catch(noop);
			if (!res) return null;
			index.delete(key);
			index.set(key, size);
			save(cache);
			return res;
		},
		/** `meta.z` is the body's size; `valid` says whether it is still wanted once written */
		async put(key, meta, body, valid) {
			const cache = await open();
			if (!cache) return body.cancel?.();
			const text = encodeURIComponent(JSON.stringify(meta));
			const size = meta.z + text.length;
			try {
				await cache.put(key, new Response(body, { headers: { 'x-dy-meta': text } }));
				// (invalidated while it was being written)
				if (!valid()) return await (index.has(key) ? remove(cache, key) : cache.delete(key));
				total += size - (index.get(key) ?? 0);
				index.delete(key);
				index.set(key, size);
				save(cache);
				for (const k of index.keys()) {
					if (total <= max) break;
					await remove(cache, k);
				}
			} catch {
				// (no room: the origin's quota is the sites' too)
			}
		},
		async delete(key) {
			const cache = await open();
			if (index.has(key)) await remove(cache, key).catch(noop);
		},
		/** every partition's copy of a URL */
		async forget(url) {
			const cache = await open();
			const prefix = urlKey(url);
			for (const k of [...index.keys()]) if (k.startsWith(prefix)) await remove(cache, k).catch(noop);
		},
	};
}

// a body passed on as it comes, and handed over once it has all arrived: one
// that fails or is given up on never reaches the cache
function tap(body, limit, done) {
	const reader = body.getReader();
	let chunks = [];
	let size = 0;
	let cancelled = false;
	return new ReadableStream({
		async pull(ctrl) {
			const { done: end, value } = await reader.read();
			if (cancelled) return;
			if (end) {
				ctrl.close();
				if (chunks) done(chunks, size);
				chunks = null;
				return;
			}
			if (chunks) {
				size += value.byteLength;
				if (size > limit) chunks = null;
				else chunks.push(value);
			}
			ctrl.enqueue(value);
		},
		cancel(why) {
			cancelled = true;
			chunks = null;
			return reader.cancel(why);
		},
	});
}

const drop = (body) => body?.cancel().catch(noop);

/**
 * `inner` behind an HTTP cache. Same `request(url, init)` and response shape.
 *
 * @param {{ request: Function, close?: Function }} inner
 * @param {{ storage?: CacheStorage, name?: string, maxSize?: number, maxEntry?: number, now?: () => number }} [o]
 */
export function withCache(inner, { storage = globalThis.caches, name = 'dynamo-http', maxSize = 256 << 20, maxEntry = 32 << 20, now = Date.now } = {}) {
	if (!storage) return inner;
	const store = createStore(storage, name, maxSize);
	// URL -> when it was last invalidated: a response asked for before that is
	// not stored
	const invalidated = new Map();
	let clock = 0;
	const refreshing = new Set();
	const current = (url, since) => !(invalidated.get(bare(url)) > since);

	async function invalidate(url, res) {
		const urls = [url];
		for (const name of ['location', 'content-location']) {
			const value = res && header(res.headers, name);
			if (!value) continue;
			try {
				const other = new URL(value, url);
				if (other.origin === new URL(url).origin) urls.push(other.href);
			} catch {}
		}
		for (const u of urls) {
			invalidated.set(bare(u), ++clock);
			if (invalidated.size > 512) invalidated.delete(invalidated.keys().next().value);
			await store.forget(u);
		}
	}

	async function lookup(key, req) {
		const response = await store.get(key);
		if (!response) return null;
		const meta = JSON.parse(decodeURIComponent(response.headers.get('x-dy-meta')));
		if (answers(meta, req)) return { meta, response };
		drop(response.body);
		return null;
	}

	const serve = ({ meta, response }) => {
		if (meta.n) drop(response.body);
		return {
			status: meta.s,
			statusText: meta.t,
			headers: meta.h,
			body: meta.n ? null : response.body,
			arrayBuffer: meta.n ? async () => new ArrayBuffer(0) : () => response.arrayBuffer(),
		};
	};

	// what came off the network, stored on its way through if it may be
	function keep(url, key, req, res, since, q) {
		const h = res.headers.filter(([k]) => !COOKIE.test(k));
		if (!storable(res.status, h)) {
			// (a server's passing failure says nothing about what is stored)
			if (res.status < 500) store.delete(key);
			return res;
		}
		const meta = { s: res.status, t: res.statusText, h, q, r: now(), z: 0, ...variant(h, req) };
		const commit = (chunks, size) => {
			meta.z = size;
			const valid = () => current(url, since);
			if (valid()) store.put(key, meta, new Blob(chunks), valid);
		};
		// (nobody reads a redirect's body)
		if (!res.body || (res.status >= 300 && res.status < 400 && header(h, 'location') !== null)) {
			meta.n = true;
			commit([], 0);
			return res;
		}
		// a length that does not come out is a body cut short
		const length = header(h, 'content-encoding') === null ? header(h, 'content-length') : null;
		if (length !== null && Number(length) > maxEntry) return res;
		const body = tap(res.body, maxEntry, (chunks, size) => {
			if (length === null || Number(length) === size) commit(chunks, size);
		});
		return { status: res.status, statusText: res.statusText, headers: res.headers, body, arrayBuffer: () => new Response(body).arrayBuffer() };
	}

	// from the network, asking whether `entry` still holds
	async function fetched(url, init, key, req, entry, since) {
		const conditions = [];
		if (entry) {
			const etag = header(entry.meta.h, 'etag');
			const modified = header(entry.meta.h, 'last-modified');
			if (etag !== null) conditions.push(['if-none-match', etag]);
			if (modified !== null) conditions.push(['if-modified-since', modified]);
		}
		const q = now();
		let res;
		try {
			res = await inner.request(url, conditions.length ? { ...init, keyed: [...init.keyed, ...conditions] } : init);
		} catch (err) {
			drop(entry?.response.body);
			throw err;
		}
		if (res.status !== 304 || !conditions.length) {
			drop(entry?.response.body);
			return keep(url, key, req, res, since, q);
		}
		drop(res.body);
		const update = res.headers.filter(([k]) => !COOKIE.test(k) && !BODY_HEADERS.has(k.toLowerCase()));
		// (the old date and age are of the response as it was, not as it is now)
		const replaced = new Set(['date', 'age', ...update.map(([k]) => k.toLowerCase())]);
		const h = entry.meta.h.filter(([k]) => !replaced.has(k.toLowerCase())).concat(update);
		const meta = { ...entry.meta, h, q, r: now(), ...variant(h, req) };
		if (directives(header(h, 'cache-control')).has('no-store')) store.delete(key);
		else if (current(url, since)) store.put(key, meta, entry.response.clone().body, () => current(url, since));
		const out = serve({ meta, response: entry.response });
		// cookies set by this answer are this one's, never the stored copy's
		out.headers = h.concat(res.headers.filter(([k]) => COOKIE.test(k)));
		return out;
	}

	// stale-while-revalidate: one refresh at a time, read to its end so it is
	// stored
	function refresh(url, init, key, req) {
		if (refreshing.has(key)) return;
		refreshing.add(key);
		const since = clock;
		lookup(key, req)
			.then((entry) => fetched(url, { ...init, signal: undefined }, key, req, entry, since))
			.then((res) => res.body?.pipeTo(new WritableStream()))
			.catch(noop)
			.finally(() => refreshing.delete(key));
	}

	// the headers a browser's own network stack adds for a cache mode
	const bypassing = (init, req, mode) => {
		if (req.has('cache-control') || req.has('pragma')) return init;
		const add = mode === 'no-cache' ? [['cache-control', 'max-age=0']] : [['cache-control', 'no-cache'], ['pragma', 'no-cache']];
		return { ...init, loose: [...(init.loose ?? []), ...add] };
	};

	return {
		async request(url, init) {
			const { method, signal } = init;
			if (method !== 'GET') {
				if (method === 'HEAD' || method === 'OPTIONS' || method === 'TRACE') return inner.request(url, init);
				// a method that may change things takes what is stored with it,
				// also when it fails on the way: the server may have had it
				let res;
				try {
					res = await inner.request(url, init);
					return res;
				} finally {
					if (!res || res.status < 400) await invalidate(url, res);
				}
			}
			const req = requestHeaders(init);
			const mode = init.cache || 'default';
			const asked = directives(req.get('cache-control'));
			if (mode === 'no-store') return inner.request(url, bypassing(init, req, mode));
			if (asked.has('no-store') || OWN.some((k) => req.has(k))) return inner.request(url, init);

			const key = keyOf(url, req);
			const since = clock;
			const entry = mode === 'reload' ? null : await lookup(key, req);
			if (signal?.aborted) {
				drop(entry?.response.body);
				throw new DOMException('aborted', 'AbortError');
			}
			const revalidate = mode === 'no-cache' || asked.has('no-cache') || asked.get('max-age') === '0' || (!req.has('cache-control') && /no-cache/i.test(req.get('pragma') ?? ''));
			if (entry) {
				if (mode === 'force-cache' || mode === 'only-if-cached') return serve(entry);
				const f = freshness(entry.meta, now());
				// (immutable is not asked about again, reload or not; a page is)
				const nav = req.has('upgrade-insecure-requests');
				if (f.fresh && (!revalidate || (f.immutable && !nav))) return serve(entry);
				if (!f.fresh && !revalidate && !nav && f.swr) {
					refresh(url, init, key, req);
					return serve(entry);
				}
			}
			if (mode === 'only-if-cached') return { status: 504, statusText: 'Gateway Timeout', headers: [], body: null, arrayBuffer: async () => new ArrayBuffer(0) };
			return fetched(url, mode === 'reload' || mode === 'no-cache' ? bypassing(init, req, mode) : init, key, req, entry, since);
		},
		/** drop what is stored for a URL something else has been sent to */
		invalidate,
		close() {
			inner.close?.();
		},
	};
}
