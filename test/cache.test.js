import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withCache } from '../src/conduit/cache.js';
import { createConduitTransport, withFallback } from '../src/conduit/index.js';

// CacheStorage, as far as the cache uses it: bodies are read whole by put(),
// and one that fails stores nothing
// every fake storage's writes still under way
const writes = new Set();
function fakeStorage() {
	const caches = new Map();
	return {
		async open(name) {
			let entries = caches.get(name);
			if (!entries) caches.set(name, (entries = new Map()));
			const url = (k) => new URL(k.url ?? k).href;
			return {
				async match(k) {
					const e = entries.get(url(k));
					return e && new Response(e.body.slice(0), { headers: e.headers });
				},
				put(k, res) {
					const headers = [...res.headers];
					const write = res.arrayBuffer().then((body) => void entries.set(url(k), { body, headers }));
					writes.add(write);
					const done = () => writes.delete(write);
					write.then(done, done);
					return write;
				},
				async delete(k) {
					return entries.delete(url(k));
				},
				async keys() {
					return [...entries.keys()].map((u) => ({ url: u }));
				},
			};
		},
	};
}

const bytes = (s) => new TextEncoder().encode(s);
const stream = (...parts) =>
	new ReadableStream({
		start(c) {
			for (const p of parts) c.enqueue(bytes(p));
			c.close();
		},
	});
const reply = (content, headers = {}, status = 200) => {
	const body = typeof content === 'string' ? stream(content) : content;
	return {
		status,
		statusText: 'OK',
		headers: Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
		body,
		arrayBuffer: () => new Response(body).arrayBuffer(),
	};
};
const text = async (res) => new TextDecoder().decode(await res.arrayBuffer());
// writes to the cache are not waited for by whoever reads the response
const settle = async () => {
	do {
		await new Promise(setImmediate);
		await Promise.allSettled(writes);
	} while (writes.size);
};

const start = Date.parse('2026-01-01T00:00:00Z');
function setup(serve, options = {}) {
	const calls = [];
	const inner = {
		async request(url, init) {
			const headers = Object.fromEntries([...init.keyed, ...init.loose]);
			calls.push({ url, method: init.method, headers });
			return serve(url, headers, init);
		},
	};
	const clock = { at: start };
	const storage = options.storage ?? fakeStorage();
	const t = withCache(inner, { now: () => clock.at, ...options, storage });
	const get = async (url, { mode, keyed = [], loose = [], method = 'GET' } = {}) => {
		const res = await t.request(url, { method, keyed, loose, cache: mode });
		const out = { status: res.status, headers: res.headers, text: await text(res) };
		await settle();
		return out;
	};
	const later = (s) => (clock.at += s * 1000);
	return { t, get, calls, later, storage };
}

test('a fresh response is answered from the cache, without its Set-Cookie', async () => {
	const { get, calls, later } = setup(() => reply('body', { 'content-type': 'text/css', 'cache-control': 'max-age=60', 'set-cookie': ['a=1', 'b=2'] }));
	const first = await get('https://a.test/x.css');
	assert.equal(first.headers.filter(([k]) => k === 'set-cookie').length, 2);
	later(30);
	const second = await get('https://a.test/x.css#part');
	assert.equal(second.text, 'body');
	assert.equal(second.status, 200);
	assert.deepEqual(second.headers, [['content-type', 'text/css'], ['cache-control', 'max-age=60']]);
	assert.equal(calls.length, 1);
	later(31);
	await get('https://a.test/x.css');
	assert.equal(calls.length, 2);
});

test('a stale response is revalidated, and a 304 refreshes it', async () => {
	let n = 0;
	const { get, calls, later } = setup((url, h) => {
		n++;
		if (h['if-none-match'] === '"v1"') return reply(null, { 'cache-control': 'max-age=100', etag: '"v1"', 'x-rev': String(n), 'set-cookie': 's=1', 'content-length': '0' }, 304);
		return reply('stored', { 'content-type': 'text/css', 'cache-control': 'max-age=10', etag: '"v1"', 'x-rev': '1', 'content-length': '6', 'last-modified': 'Mon, 01 Dec 2025 00:00:00 GMT' });
	});
	await get('https://a.test/x');
	later(20);
	const second = await get('https://a.test/x');
	assert.equal(calls[1].headers['if-none-match'], '"v1"');
	assert.equal(calls[1].headers['if-modified-since'], 'Mon, 01 Dec 2025 00:00:00 GMT');
	assert.equal(second.status, 200);
	assert.equal(second.text, 'stored');
	const got = Object.fromEntries(second.headers);
	assert.equal(got['x-rev'], '2');
	assert.equal(got['content-length'], '6', 'the body is the stored one');
	assert.equal(got['set-cookie'], 's=1');
	later(50);
	const third = await get('https://a.test/x');
	assert.equal(calls.length, 2, 'fresh again for the 304\u2019s max-age');
	assert.equal(third.text, 'stored');
	assert.ok(!third.headers.some(([k]) => k === 'set-cookie'));
});

test('freshness from Expires, Age, and Last-Modified', async () => {
	const date = new Date(start).toUTCString();
	const headers = {
		expires: { date, expires: new Date(start + 100e3).toUTCString() },
		age: { date, 'cache-control': 'max-age=100', age: '60' },
		// a tenth of the ten days since it last changed
		heuristic: { date, 'last-modified': new Date(start - 1000e3).toUTCString() },
		past: { date, expires: '0', etag: '"e"' },
	};
	for (const [name, seconds] of [['expires', 100], ['age', 40], ['heuristic', 100], ['past', 0]]) {
		const { get, calls, later } = setup(() => reply('x', headers[name]));
		await get('https://a.test/');
		if (seconds) {
			later(seconds - 1);
			await get('https://a.test/');
			assert.equal(calls.length, 1, `${name}: fresh`);
			later(2);
		}
		await get('https://a.test/');
		assert.equal(calls.length, 2, `${name}: stale`);
	}
});

test('no-store is not kept, no-cache is asked about every time, Vary tells requests apart', async () => {
	const cc = { '/no-store': 'no-store, max-age=60', '/no-cache': 'no-cache, max-age=60', '/vary': 'max-age=60', '/star': 'max-age=60' };
	const vary = { '/vary': 'X-Kind', '/star': '*' };
	const { get, calls } = setup((url, h) => {
		const path = new URL(url).pathname;
		if (h['if-none-match']) return reply(null, {}, 304);
		return reply(h['x-kind'] ?? 'x', { 'cache-control': cc[path], etag: '"e"', ...(vary[path] ? { vary: vary[path] } : {}) });
	});
	for (const path of ['/no-store', '/star']) {
		await get(`https://a.test${path}`);
		await get(`https://a.test${path}`);
		assert.equal(calls.at(-1).headers['if-none-match'], undefined);
	}
	await get('https://a.test/no-cache');
	assert.equal((await get('https://a.test/no-cache')).text, 'x');
	assert.equal(calls.at(-1).headers['if-none-match'], '"e"');
	const before = calls.length;
	const as = (kind) => get('https://a.test/vary', { keyed: [['x-kind', kind]] });
	await as('one');
	assert.equal((await as('one')).text, 'one');
	assert.equal(calls.length, before + 1);
	assert.equal((await as('two')).text, 'two');
	assert.equal(calls.length, before + 2);
});

test('the fetch cache modes', async () => {
	let version = 0;
	const { get, calls, later } = setup((url, h) => reply(`v${++version}`, { 'content-type': 'image/png', 'cache-control': 'max-age=60' }));
	const url = 'https://a.test/i';
	assert.equal((await get(url, { mode: 'only-if-cached' })).status, 504);
	assert.equal(calls.length, 0);
	assert.equal((await get(url)).text, 'v1');

	assert.equal((await get(url, { mode: 'no-store' })).text, 'v2');
	assert.equal(calls.at(-1).headers['cache-control'], 'no-cache');
	assert.equal((await get(url)).text, 'v1', 'no-store stored nothing');

	assert.equal((await get(url, { mode: 'reload' })).text, 'v3');
	assert.equal(calls.at(-1).headers.pragma, 'no-cache');
	assert.equal((await get(url)).text, 'v3', 'reload stored its answer');

	assert.equal((await get(url, { mode: 'no-cache' })).text, 'v4');
	assert.equal(calls.at(-1).headers['cache-control'], 'max-age=0');

	assert.equal((await get(url, { keyed: [['cache-control', 'max-age=0']] })).text, 'v5');

	later(3600);
	assert.equal((await get(url, { mode: 'force-cache' })).text, 'v5');
	assert.equal((await get(url, { mode: 'only-if-cached' })).text, 'v5');
	assert.equal(calls.length, 5);
});

test('immutable is not asked about again while fresh, unless it is a page', async () => {
	const { get, calls } = setup(() => reply('x', { 'cache-control': 'public, max-age=60, immutable', etag: '"e"' }));
	await get('https://a.test/a.js');
	await get('https://a.test/a.js', { mode: 'no-cache' });
	assert.equal(calls.length, 1);
	const page = { loose: [['upgrade-insecure-requests', '1']] };
	await get('https://a.test/', page);
	await get('https://a.test/', { ...page, mode: 'no-cache' });
	assert.equal(calls.length, 3);
});

test('what one login was given is not given to another', async () => {
	const types = {
		'/page': { 'content-type': 'text/html' },
		'/mine.png': { 'content-type': 'image/png', 'cache-control': 'private, max-age=60' },
		'/logo.png': { 'content-type': 'image/png' },
		'/open': { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' },
	};
	const { get, calls } = setup((url, h) => reply(`${h.cookie ?? h.authorization ?? 'anon'}`, { 'cache-control': 'max-age=60', ...types[new URL(url).pathname] }));
	const as = async (path, header, value) => (await get(`https://a.test${path}`, { keyed: value ? [[header, value]] : [] })).text;
	for (const path of ['/page', '/mine.png']) {
		assert.equal(await as(path, 'cookie', 'u=1'), 'u=1');
		assert.equal(await as(path, 'cookie', 'u=2'), 'u=2');
		assert.equal(await as(path), 'anon');
	}
	// shared by nature, or said to be
	for (const path of ['/logo.png', '/open']) {
		assert.equal(await as(path, 'cookie', 'u=1'), 'u=1');
		assert.equal(await as(path, 'cookie', 'u=2'), 'u=1');
	}
	const before = calls.length;
	assert.equal(await as('/open', 'authorization', 'Bearer a'), 'Bearer a');
	assert.equal(await as('/open', 'authorization', 'Bearer b'), 'Bearer b');
	assert.equal(calls.length, before + 2);
});

test('a CORS answer is kept to its origin and its credentials mode', async () => {
	const { get, calls } = setup(() => reply('x', { 'content-type': 'font/woff2', 'cache-control': 'max-age=60', 'access-control-allow-origin': '*' }));
	const as = (...keyed) => get('https://cdn.test/f', { keyed });
	await as();
	await as(['origin', 'https://a.test']);
	await as(['origin', 'https://b.test']);
	await as(['origin', 'https://b.test'], ['cookie', 'c=1']);
	assert.equal(calls.length, 4);
	await as(['origin', 'https://b.test'], ['cookie', 'c=2']);
	assert.equal(calls.length, 4);
});

test('subresources are partitioned by the site asking', async () => {
	const { get, calls } = setup(() => reply('x', { 'cache-control': 'public, max-age=60' }));
	const from = (referer) => get('https://cdn.test/lib', { loose: [['referer', referer]] });
	await from('https://www.a.test/one');
	await from('https://a.test/two');
	assert.equal(calls.length, 1);
	await from('https://b.test/');
	assert.equal(calls.length, 2);
});

test('ranges, the page\u2019s own conditions and partial answers go past the cache', async () => {
	const { get, calls } = setup((url, h) => {
		if (h.range) return reply('par', { 'cache-control': 'max-age=60', 'content-range': 'bytes 0-2/7' }, 206);
		return reply('whole!!', { 'cache-control': 'max-age=60' });
	});
	const url = 'https://a.test/v';
	const range = { keyed: [['range', 'bytes=0-2']] };
	assert.equal((await get(url, range)).status, 206);
	assert.equal((await get(url)).text, 'whole!!');
	assert.equal((await get(url, range)).text, 'par');
	await get(url, { keyed: [['if-none-match', '"z"']] });
	assert.equal(calls.length, 4);
	assert.equal((await get(url)).text, 'whole!!');
	assert.equal(calls.length, 4);
});

test('an unsafe method takes the stored copies of its URL with it', async () => {
	let version = 0;
	let release;
	const { t, get, calls } = setup(async (url, h, init) => {
		if (init.method !== 'GET') return reply('', url.endsWith('/form') ? { location: '/list' } : {}, url.endsWith('/form') ? 303 : 200);
		const mine = ++version;
		if (url.endsWith('/slow') && mine === 1) await new Promise((r) => (release = r));
		return reply(`v${mine}`, { 'cache-control': 'max-age=60' });
	});
	await get('https://a.test/list');
	await get('https://a.test/list', { loose: [['referer', 'https://b.test/']] });
	await get('https://a.test/form', { method: 'POST' });
	assert.equal((await get('https://a.test/list')).text, 'v3');
	assert.equal((await get('https://a.test/list', { loose: [['referer', 'https://b.test/']] })).text, 'v4');

	// a GET asked before the change and answered after it is not stored
	version = 0;
	const slow = get('https://a.test/slow');
	await settle();
	await t.request('https://a.test/slow', { method: 'DELETE', keyed: [], loose: [] });
	release();
	assert.equal((await slow).text, 'v1');
	const before = calls.length;
	assert.equal((await get('https://a.test/slow')).text, 'v2');
	assert.equal(calls.length, before + 1);
});

test('a POST that goes past the cached transport still invalidates it', async () => {
	let version = 0;
	const primary = withCache({ request: async () => reply(`v${++version}`, { 'cache-control': 'max-age=60' }) }, { storage: fakeStorage() });
	const t = withFallback(primary, { request: async () => reply('') });
	const get = async () => text(await t.request('https://a.test/x', { method: 'GET', keyed: [], loose: [] }));
	assert.equal(await get(), 'v1');
	await settle();
	await t.request('https://a.test/x', { method: 'POST', keyed: [['cookie', 'cf_clearance=1']], loose: [] });
	await settle();
	assert.equal(await get(), 'v2');
});

test('the body streams as it arrives, and only a whole one is stored', async () => {
	let source;
	let cancelled = false;
	const { t, get, calls } = setup((url) => {
		const path = new URL(url).pathname;
		if (path === '/short') return reply('abc', { 'cache-control': 'max-age=60', 'content-length': '10' });
		return reply(
			new ReadableStream({
				start(c) {
					source = c;
					c.enqueue(bytes('first'));
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ 'cache-control': 'max-age=60' },
		);
	});
	const open = async (path) => (await t.request(`https://a.test${path}`, { method: 'GET', keyed: [], loose: [] })).body.getReader();

	let reader = await open('/whole');
	assert.equal(new TextDecoder().decode((await reader.read()).value), 'first', 'readable before the end');
	source.enqueue(bytes(' last'));
	source.close();
	while (!(await reader.read()).done);
	await settle();
	assert.equal((await get('https://a.test/whole')).text, 'first last');
	assert.equal(calls.length, 1);

	reader = await open('/broken');
	await reader.read();
	source.error(new Error('connection lost'));
	await assert.rejects(reader.read(), /connection lost/);

	reader = await open('/dropped');
	await reader.read();
	await reader.cancel();
	assert.ok(cancelled);

	await get('https://a.test/short');
	await settle();
	for (const path of ['/broken', '/dropped', '/short']) {
		const before = calls.length;
		(await open(path)).cancel();
		await settle();
		assert.equal(calls.length, before + 1, path);
	}
});

test('a permanent redirect is kept though nobody reads its body', async () => {
	const { t, calls } = setup(() => reply('moved', { location: '/new' }, 301));
	const init = { method: 'GET', keyed: [], loose: [] };
	await t.request('https://a.test/old', init);
	await settle();
	const again = await t.request('https://a.test/old', init);
	assert.equal(again.status, 301);
	assert.deepEqual(again.headers, [['location', '/new']]);
	assert.equal(calls.length, 1);
});

test('stale-while-revalidate answers at once and refreshes behind', async () => {
	let version = 0;
	const { get, calls, later } = setup(() => reply(`v${++version}`, { 'content-type': 'text/javascript', 'cache-control': 'max-age=10, stale-while-revalidate=100' }));
	await get('https://a.test/a.js');
	later(20);
	assert.equal((await get('https://a.test/a.js')).text, 'v1');
	assert.equal(calls.length, 2);
	assert.equal((await get('https://a.test/a.js')).text, 'v2');
	assert.equal(calls.length, 2);
	later(200);
	assert.equal((await get('https://a.test/a.js')).text, 'v3', 'too stale to answer with');
});

test('the cache is bounded: least recently used goes, and the oversized never enters', async () => {
	const storage = fakeStorage();
	const serve = (url) => reply('x'.repeat(url.endsWith('/big') ? 5000 : 1000), { 'cache-control': 'public, max-age=60' });
	const options = { storage, maxSize: 2700, maxEntry: 4000 };
	const first = setup(serve, options);
	await first.get('https://a.test/1');
	await first.get('https://a.test/2');
	await first.get('https://a.test/1');
	await first.get('https://a.test/3');
	assert.equal(first.calls.length, 3);
	await first.get('https://a.test/1');
	await first.get('https://a.test/3');
	assert.equal(first.calls.length, 3);
	await first.get('https://a.test/2');
	assert.equal(first.calls.length, 4, 'evicted');
	await first.get('https://a.test/big');
	await first.get('https://a.test/big');
	assert.equal(first.calls.length, 6);

	// a restarted worker finds what was stored, and its sizes
	await new Promise((r) => setTimeout(r, 600));
	const second = setup(serve, options);
	await second.get('https://a.test/2');
	assert.equal(second.calls.length, 0);
});

test('the conduit transport answers a repeated request without its SharedWorker', async () => {
	const posted = [];
	const port = {
		postMessage(msg) {
			if (msg.type !== 'fetch') return;
			posted.push(msg);
			queueMicrotask(() => {
				this.onmessage({ data: { type: 'fetch-res', id: msg.id, status: 200, statusText: 'OK', headers: [['cache-control', 'max-age=60']] } });
				this.onmessage({ data: { type: 'fetch-chunk', id: msg.id, chunk: bytes('hi').buffer } });
				this.onmessage({ data: { type: 'fetch-end', id: msg.id } });
			});
		},
	};
	const t = createConduitTransport(async () => port, { storage: fakeStorage() });
	const get = async () => text(await t.request('https://a.test/', { method: 'GET', keyed: [], loose: [] }));
	assert.equal(await get(), 'hi');
	await settle();
	assert.equal(await get(), 'hi');
	assert.equal(posted.length, 1);
	t.close();
});
