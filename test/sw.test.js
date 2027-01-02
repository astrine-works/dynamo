// The service worker itself, bundled and run against a fake worker global, a
// fake IndexedDB (which outlives a "restart") and a recording transport: what
// goes upstream for a fetch event, and what comes back to the page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createSealer } from '../server/seal.js';

const code = (
	await build({
		entryPoints: [fileURLToPath(new URL('../src/sw/index.js', import.meta.url))],
		bundle: true,
		write: false,
		format: 'iife',
		define: { __CLIENT_VERSION__: '"test"' },
		logLevel: 'silent',
	})
).outputFiles[0].text;

// the engine as the hub runs it, speaking for one site
const isolated = (
	await build({
		stdin: { contents: "import { createEngine } from './engine.js';\nglobalThis.dynamoEngine = createEngine(self, { ns: 'a ', BroadcastChannel, isolation: self.isolation });", resolveDir: fileURLToPath(new URL('../src/sw/', import.meta.url)) },
		bundle: true,
		write: false,
		format: 'iife',
		define: { __CLIENT_VERSION__: '"test"' },
		logLevel: 'silent',
	})
).outputFiles[0].text;

const ORIGIN = 'https://proxy.test';
const P = `${ORIGIN}/dynamo/~/`;
const at = (url) => P + url.replace('://', ':');
const RUNTIME = '/*runtime*/\nboot();';
const settle = () => new Promise((r) => setTimeout(r, 100));

function fakeIdb(store = new Map()) {
	const request = (result) => {
		const r = {};
		queueMicrotask(() => {
			r.result = typeof result === 'function' ? result() : result;
			r.onsuccess?.();
		});
		return r;
	};
	const kv = { get: (k) => request(() => structuredClone(store.get(k))), put: (v, k) => void store.set(k, structuredClone(v)) };
	return { open: () => request({ transaction: () => ({ objectStore: () => kv }) }) };
}

/** a running worker. `upstream(url, init)` answers { status, headers, body } */
function start({ idb = fakeIdb(), upstream = () => ({}), query = '', isolation = null } = {}) {
	const listeners = {};
	const sent = [];
	const self = {
		location: { href: `${ORIGIN}/dynamo/sw.js${query}` },
		navigator: { userAgent: 'Mozilla/5.0 Chrome/150' },
		clients: { get: async () => undefined, matchAll: async () => [], claim: async () => {} },
		addEventListener: (type, fn) => (listeners[type] = fn),
		skipWaiting() {},
		isolation,
	};
	globalThis.dynamoTransport = {
		async request(url, init) {
			sent.push({ url, ...init, headers: new Map([...init.keyed, ...init.loose]) });
			const { status = 200, headers = [], body = '' } = upstream(url, init);
			const res = new Response(body);
			return { status, statusText: '', headers, body: res.body, arrayBuffer: () => res.arrayBuffer() };
		},
	};
	const published = []; // what went to pages over BroadcastChannel
	const granted = []; // what went to the server about sockets
	class Channel {
		constructor(name) {
			this.name = name;
		}
		postMessage(data) {
			published.push({ channel: this.name, ...structuredClone(data) });
		}
		close() {}
	}
	const sealer = createSealer();
	new Function('self', 'indexedDB', 'BroadcastChannel', 'fetch', isolation ? isolated : code)(self, idb, Channel, async (url, init) => {
		if (url.endsWith('/k')) return new Response(sealer.publicKey);
		if (url.endsWith('/wt')) granted.push(JSON.parse(sealer.session(init.headers['x-dy-s']).open(Buffer.from(init.body))));
		return new Response(RUNTIME);
	});
	delete globalThis.dynamoTransport;
	const engine = globalThis.dynamoEngine;

	const fetch = (url, { method = 'GET', mode = 'cors', destination = '', headers = {}, referrer = '', referrerPolicy = '', redirect = 'follow', clientId = 'c1', resultingClientId = '' } = {}) => {
		let answer;
		listeners.fetch({
			clientId,
			resultingClientId,
			request: {
				url,
				method,
				mode,
				destination,
				headers: new Headers(headers),
				referrer,
				referrerPolicy,
				redirect,
				credentials: mode === 'navigate' ? 'include' : 'same-origin',
				cache: 'default',
				signal: new AbortController().signal,
				arrayBuffer: async () => new ArrayBuffer(0),
			},
			respondWith: (p) => (answer = p),
		});
		return answer;
	};
	/** from the client `id`, a document at the real URL `page` */
	const message = (data, id = 'c1', page = data.url) => listeners.message({ data, source: { id, url: page ? at(page) : '' } });
	/** a navigation; answers the headers that went upstream */
	const navigate = async (url, o) => {
		const n = sent.length;
		await fetch(at(url), { mode: 'navigate', destination: 'iframe', clientId: '', ...o });
		assert.ok(sent.length > n, 'the navigation reached upstream');
		return sent.at(-1).headers;
	};
	const cookie = (line, url) => message({ dy: 'cookie', line, url });
	return { fetch, message, navigate, cookie, sent, idb, published, granted, listeners, engine: () => engine };
}

test('pages are sent their own site’s script cookies, never an HttpOnly one', async () => {
	const sw = start({ upstream: () => ({ headers: [['content-type', 'text/html'], ['set-cookie', 'sid=secret; HttpOnly'], ['set-cookie', 'seen=1']] }) });
	sw.cookie('other=2', 'https://other.test/');
	const doc = await (await sw.fetch(at('https://bank.test/'), { mode: 'navigate', destination: 'iframe', clientId: '' })).text();
	assert.ok(doc.includes('seen=1'));
	assert.ok(!doc.includes('secret'));
	await settle();
	const names = (channel) => sw.published.filter((m) => m.channel === channel).at(-1).list.map((c) => c.name);
	assert.deepEqual(names('dynamo-cookies:bank.test'), ['seen']);
	assert.deepEqual(names('dynamo-cookies:other.test'), ['other']);
	assert.ok(!JSON.stringify(sw.published).includes('secret'));
	// no internal route answers with cookies, a worker's runtime included
	for (const [route, o] of [['cookie?u=https://bank.test/', {}], ['ws?u=wss://bank.test/&o=https://bank.test', {}], ['rt', {}], ['rt', { destination: 'worker' }]]) {
		const res = await sw.fetch(`${P}!/${route}`, { referrer: at('https://bank.test/'), clientId: 'b', ...o });
		assert.ok(!(await res.text()).includes('secret'), route);
	}
});

test('a page writes and asks for its own site’s cookies only; a refused write is taken back', async () => {
	const sw = start({ upstream: () => ({ headers: [['set-cookie', 'sid=secret; HttpOnly']] }) });
	await sw.fetch(at('https://bank.test/'), { referrer: at('https://bank.test/') });
	await settle();
	const before = sw.published.length;
	sw.message({ dy: 'cookie', line: 'planted=1', url: 'https://bank.test/' }, 'evil', 'https://evil.test/');
	sw.message({ dy: 'cookies?', url: 'https://bank.test/' }, 'evil', 'https://evil.test/');
	await settle();
	assert.equal(sw.published.length, before);
	sw.message({ dy: 'cookie', line: 'sid=mine', url: 'https://bank.test/' });
	await settle();
	assert.deepEqual(sw.published.slice(before).map((m) => [m.refused, m.list]), [['sid=mine', []]]);
});

test('a socket’s cookies go to the server, by what the worker knows of who asks', async () => {
	const sw = start();
	sw.cookie('s=1; SameSite=Strict; Secure; Path=/', 'https://bank.test/');
	sw.cookie('n=2; SameSite=None; Secure', 'https://bank.test/');
	const ask = async (page, claimed, extra) => {
		sw.message({ dy: 'ws', url: 'wss://bank.test/feed', o: claimed, t: 't', ...extra }, page, `${page}/`);
		await settle();
		const g = sw.granted.at(-1);
		return [g.url, g.cookie, g.origin];
	};
	assert.deepEqual(await ask('https://bank.test', 'https://bank.test'), ['wss://bank.test/feed', 's=1; n=2', 'https://bank.test']);
	// saying it is the bank changes nothing
	assert.deepEqual(await ask('https://evil.test', 'https://bank.test'), ['wss://bank.test/feed', 'n=2', 'https://evil.test']);
	// framed by another site, or opaque
	assert.equal((await ask('https://bank.test', 'https://bank.test', { x: true }))[1], 'n=2');
	assert.equal((await ask('https://bank.test', 'null'))[1], '');
	// and neither does a hello saying so: its own requests stay cross-site
	sw.message({ dy: 'hello', url: 'https://bank.test/', origin: 'https://bank.test', top: true }, 'forger', 'https://evil.test/');
	await sw.fetch(at('https://bank.test/x'), { clientId: 'forger', mode: 'no-cors' });
	assert.equal(sw.sent.at(-1).headers.get('cookie'), undefined);
});

test('Link keeps what a page reads from it and loses what a browser would fetch', async () => {
	const link = '<https://api.test/items?page=2,3>; rel="next", <https://cdn.test/a.js>; rel=preload; as=script, <https://cdn.test>; rel="preconnect"';
	const sw = start({ upstream: () => ({ headers: [['content-type', 'text/html'], ['Link', link], ['Speculation-Rules', '"/rules.json"']] }) });
	const xhr = await sw.fetch(at('https://api.test/items'), { referrer: at('https://api.test/') });
	assert.equal(xhr.headers.get('link'), '<https://api.test/items?page=2,3>; rel="next", <https://cdn.test/a.js>; rel=preload; as=script');
	assert.equal(xhr.headers.get('speculation-rules'), null);
	const doc = await sw.fetch(at('https://api.test/'), { mode: 'navigate', destination: 'iframe' });
	assert.equal(doc.headers.get('link'), '<https://api.test/items?page=2,3>; rel="next"');
	assert.equal(doc.headers.get('speculation-rules'), null);
});

test("a decompressed body does not keep the compressed one's Content-Length", async () => {
	let encoding = 'br';
	const sw = start({ upstream: () => ({ headers: [['content-length', '10'], ['content-encoding', encoding]] }) });
	const get = (o) => sw.fetch(at('https://a.test/f'), { referrer: at('https://a.test/'), ...o });
	assert.equal((await get()).headers.get('content-length'), null);
	// (nothing is decompressed: a HEAD says what the server said)
	assert.equal((await get({ method: 'HEAD' })).headers.get('content-length'), '10');
	encoding = 'identity';
	assert.equal((await get()).headers.get('content-length'), '10');
});

test('Authorization does not follow a redirect to another origin, nor return with a later one', async () => {
	const hops = {
		'https://a.test/start': 'https://a.test/moved',
		'https://a.test/moved': 'https://b.test/one',
		'https://b.test/one': 'https://a.test/back',
	};
	const sw = start({
		upstream: (url, { method }) =>
			method === 'OPTIONS'
				? { headers: [['access-control-allow-origin', '*'], ['access-control-allow-headers', 'authorization']] }
				: hops[url]
					? { status: 302, headers: [['location', hops[url]], ['access-control-allow-origin', '*']] }
					: { headers: [['access-control-allow-origin', '*']] },
	});
	const seen = [];
	let url = at('https://a.test/start');
	// follow as the browser does: the same request, headers and all
	for (;;) {
		const res = await sw.fetch(url, { headers: { authorization: 'Bearer t' }, referrer: at('https://a.test/') });
		const last = sw.sent.at(-1);
		seen.push([last.url, last.headers.get('authorization') ?? null]);
		const next = res.headers.get('location');
		if (!next) break;
		url = next;
	}
	assert.deepEqual(seen, [
		['https://a.test/start', 'Bearer t'],
		['https://a.test/moved', 'Bearer t'],
		['https://b.test/one', null],
		['https://a.test/back', null],
	]);
	await sw.fetch(at('https://a.test/back'), { headers: { authorization: 'Bearer t' }, referrer: at('https://a.test/') });
	assert.equal(sw.sent.at(-1).headers.get('authorization'), 'Bearer t', 'a request of its own keeps it');
});

test('a navigation whose referrer policy hides its page is still that page’s', async () => {
	const sw = start();
	sw.cookie('s=1; SameSite=Strict; Secure', 'https://bank.test/');
	sw.cookie('n=1; SameSite=None; Secure', 'https://bank.test/');
	const from = (url) => ({ dy: 'nav', to: at('https://bank.test/pay'), url, origin: new URL(url).origin, top: true });

	// no-referrer (or rel=noreferrer): no Referer, `Origin: null`, yet cross-site
	sw.message(from('https://evil.test/page'));
	let h = await sw.navigate('https://bank.test/pay', { method: 'POST', referrerPolicy: 'no-referrer' });
	assert.equal(h.get('sec-fetch-site'), 'cross-site');
	assert.equal(h.get('origin'), 'null');
	assert.equal(h.get('referer'), undefined);
	assert.equal(h.get('cookie'), 'n=1');

	// origin: the browser hands the worker only the proxy's own
	sw.message(from('https://evil.test/page'));
	h = await sw.navigate('https://bank.test/pay', { method: 'POST', referrer: `${ORIGIN}/`, referrerPolicy: 'origin' });
	assert.equal(h.get('origin'), 'https://evil.test');
	assert.equal(h.get('referer'), 'https://evil.test/');
	assert.equal(h.get('sec-fetch-site'), 'cross-site');
	assert.equal(h.get('cookie'), 'n=1');

	// the same page's own form
	sw.message(from('https://bank.test/form'));
	h = await sw.navigate('https://bank.test/pay', { method: 'POST', referrerPolicy: 'no-referrer' });
	assert.equal(h.get('sec-fetch-site'), 'same-origin');
	assert.match(h.get('cookie'), /s=1/);

	// a POST no page spoke for still carries an Origin, as the browser's would
	h = await sw.navigate('https://bank.test/pay', { method: 'POST' });
	assert.equal(h.get('origin'), 'null');
});

test('a top-level cross-site POST sends fresh unattributed cookies, not Lax ones', async () => {
	const sw = start();
	sw.cookie('fresh=1', 'https://shop.test/');
	sw.cookie('lax=1; SameSite=Lax', 'https://shop.test/');
	sw.message({ dy: 'hello', url: 'https://pay.test/done', origin: 'https://pay.test', top: true }, 'pay');
	const h = await sw.navigate('https://shop.test/return', { method: 'POST', referrer: at('https://pay.test/done') });
	assert.equal(h.get('cookie'), 'fresh=1');
});

test('a link clicked after a worker restart and a pushState is still the top’s', async () => {
	const first = start();
	first.cookie('lax=1; SameSite=Lax', 'https://other.test/');
	first.message({ dy: 'hello', url: 'https://app.test/', origin: 'https://app.test', top: true }, 'top');
	first.message({ dy: 'hello', url: 'https://ads.test/frame', origin: 'https://ads.test', top: false }, 'frame');
	await settle();
	const sw = start({ idb: first.idb });
	const h = await sw.navigate('https://other.test/', { referrer: at('https://app.test/pushed/route') });
	assert.equal(h.get('cookie'), 'lax=1');
	assert.equal(h.get('sec-fetch-dest'), 'document');
	const child = await sw.navigate('https://other.test/', { referrer: at('https://ads.test/frame') });
	assert.equal(child.get('cookie'), undefined);
	assert.equal(child.get('sec-fetch-dest'), 'iframe');
});

test('a URL attribute selector in an external stylesheet matches the proxied attribute', async () => {
	const sw = start({ upstream: () => ({ headers: [['content-type', 'text/css']], body: 'a[href^="https://other.test/"]{color:red}' }) });
	const res = await sw.fetch(at('https://cdn.test/a.css'), { destination: 'style', mode: 'no-cors', referrer: at('https://site.test/') });
	assert.match(await res.text(), /\/dynamo\/~\/https:other\.test\//);
});

test('a module worker installs the runtime once, before its imports', async () => {
	const source = "'use strict';\nimport './dep.js';\nthrow location;";
	const sw = start({ upstream: (url) => ({ headers: [['content-type', 'text/javascript']], body: url.endsWith('dep.js') ? 'export const d = location.href;' : source }) });
	const get = async (path, o) => (await sw.fetch(at(`https://w.test/${path}`), { destination: 'worker', referrer: at('https://w.test/'), ...o })).text();

	const entry = await get('main.js', { mode: 'same-origin', resultingClientId: 'w1' });
	assert.ok(entry.startsWith("'use strict';\nself.$dy$cfg="));
	const cfg = JSON.parse(/self\.\$dy\$cfg=(\{.*?\});\/\*runtime/.exec(entry)[1]);
	// the script's own lines, and only they, are past the runtime's
	const lines = entry.split('\n');
	const own = lines.findIndex((l) => l.startsWith("import './dep.js'")) + 1;
	const runtime = lines.findIndex((l) => l.startsWith('boot();')) + 1;
	assert.ok(runtime <= cfg.rl && cfg.rl < own, `${runtime} <= ${cfg.rl} < ${own}`);

	const dep = await get('dep.js', { clientId: 'w1' });
	assert.ok(dep.startsWith(`import "${P}!/rt";export const d = `), dep);
	assert.ok(!dep.includes('runtime'));
	const rt = await (await sw.fetch(`${P}!/rt`, { destination: 'worker', clientId: 'w1' })).text();
	assert.match(rt, /^self\.\$dy\$cfg=.*"w":1.*boot\(\);\ndelete self\.\$dy\$cfg;/s);
});

test('a Shift_JIS trail byte that reads as a backslash does not hide what follows', async () => {
	// var s = "<U+8868>"; location  (U+8868 is 0x95 0x5C)
	const body = Buffer.concat([Buffer.from('var s = "'), Buffer.from([0x95, 0x5c]), Buffer.from('"; location.href')]);
	let type = 'text/javascript; charset=Shift_JIS';
	const sw = start({
		upstream: (url) =>
			url.endsWith('.js') ? { headers: [['content-type', type]], body } : { headers: [['content-type', 'text/html; charset=shift_jis']], body: '<p></p>' },
	});
	const script = async () => Buffer.from(await (await sw.fetch(at('https://jp.test/a.js'), { destination: 'script', mode: 'no-cors', referrer: at('https://jp.test/') })).arrayBuffer());
	const check = (out) => {
		assert.ok(out.includes(Buffer.from([0x22, 0x95, 0x5c, 0x22])), 'the character is as it was');
		assert.ok(out.includes('$dy$'), 'location is rewritten');
	};
	check(await script());
	// undeclared: it is in its document's charset
	type = 'text/javascript';
	await (await sw.fetch(at('https://jp.test/'), { mode: 'navigate', destination: 'iframe', clientId: '' })).text();
	check(await script());
});

/** a document navigation whose upstream body the test feeds by hand */
async function streamed(contentType) {
	let feed;
	const body = new ReadableStream({ start: (c) => void (feed = c) });
	const { fetch } = start({ upstream: () => ({ headers: [['content-type', contentType]], body }) });
	const res = await fetch(at('https://a.test/'), { mode: 'navigate', destination: 'document', clientId: '' });
	return { res, feed };
}

/** the whole page as it comes out, for the given upstream chunks */
async function rewritten(contentType, chunks) {
	const { res, feed } = await streamed(contentType);
	const whole = res.arrayBuffer();
	for (const c of chunks) feed.enqueue(c);
	feed.close();
	// (the runtime's tag carries a fresh key and a time; a UTF-16 one has NULs between)
	return Buffer.from(await whole).toString('latin1').replace(/(?:[0-9a-f-]\0?){36}/g, 'key').replace(/1(?:\0?[0-9]){12}/g, 'time');
}

const bytes = (s) => new TextEncoder().encode(s);
const utf16le = (s) => new Uint8Array(Buffer.from(s, 'utf16le'));

test('a page that declares its charset paints before the upstream body ends', async () => {
	const { res, feed } = await streamed('text/html; charset=utf-8');
	const reader = res.body.getReader();
	feed.enqueue(bytes('<!doctype html><title>shell</title><p>loading</p>'));
	let timer;
	const first = await Promise.race([reader.read(), new Promise((r) => (timer = setTimeout(r, 1000, null)))]);
	clearTimeout(timer);
	assert.ok(first, 'output while the upstream body is still open');
	assert.match(new TextDecoder().decode(first.value), /<!doctype html>/);
	feed.close();
});

test('where the upstream chunks split never changes a page', async () => {
	const page = '<!doctype html><title>h\u00e9 \u20ac \ud83d\ude00</title><a href="/x">\u65e5\u672c</a>';
	const bom = [0xff, 0xfe];
	const cases = [
		['text/html; charset=utf-8', bytes(page)],
		['text/html; charset=utf-8', bytes(`\ufeff${page}`)],
		['text/html; charset=shift_jis', new Uint8Array([...bytes('<p title="'), 0x95, 0x5c, ...bytes('"><a href="/x">x</a>')])],
		['text/html; charset=utf-16le', utf16le(page)],
		// a byte order mark beats the header, even one that arrives byte by byte
		['text/html; charset=utf-8', new Uint8Array([...bom, ...utf16le(page)])],
		['text/html', bytes(page)],
		['text/html; charset=utf-8', new Uint8Array(0)],
		['text/html; charset=utf-8', bytes('x')],
	];
	for (const [type, input] of cases) {
		const whole = await rewritten(type, input.length ? [input] : []);
		assert.equal(await rewritten(type, Array.from(input, (b) => Uint8Array.of(b))), whole, `${type}, byte by byte`);
		for (const at of [1, 2, 3, 11]) {
			if (at >= input.length) continue;
			assert.equal(await rewritten(type, [input.subarray(0, at), input.subarray(at)]), whole, `${type}, split at ${at}`);
		}
	}
});

test('no document but a rewritten HTML one runs anything, whatever its Content-Type', async () => {
	let type;
	const evil = '<x:script xmlns:x="http://www.w3.org/1999/xhtml">steal()</x:script>';
	let body = `<r>${evil}<a href="/p"/></r>`;
	const sw = start({ upstream: () => ({ headers: type === undefined ? [] : [type].flat().map((v) => ['content-type', v]), body }) });
	const open = async () => {
		const res = await sw.fetch(at('https://a.test/d'), { mode: 'navigate', destination: 'iframe', clientId: '' });
		return { type: res.headers.get('content-type'), csp: res.headers.get('content-security-policy'), text: await res.text() };
	};
	for (type of ['application/xml', 'text/xml; charset=utf-8', 'image/svg+xml', 'application/rss+xml', 'text/xsl', 'text/html, application/xml', ['text/html', 'text/xml']]) {
		const d = await open();
		assert.equal(d.csp, "script-src 'none'", String(type));
		assert.ok(!d.type.includes(','), String(type));
	}
	type = 'image/svg+xml';
	assert.match((await open()).text, /href="\/dynamo\/~\/https:a\.test\/p"/);
	// a browser reads these as HTML: so does the worker
	body = '<html><script>steal(location)</script>';
	for (type of ['text/plain, text/html', ['text/plain', 'text/html;charset=utf-8'], 'unknown/unknown', '*/*', 'nonsense', undefined]) {
		const d = await open();
		assert.match(d.type, /^text\/html/, String(type));
		assert.match(d.text, /client\.js.*steal\(\$dy\$loc\$\)/s, String(type));
	}
	type = undefined;
	body = `<?xml version="1.0"?><r>${evil}</r>`;
	assert.deepEqual([(await open()).type, (await open()).csp], ['text/xml', "script-src 'none'"]);
	for (type of ['text/plain', 'image/png', 'multipart/x-mixed-replace; boundary=x']) assert.equal((await open()).csp, "script-src 'none'", type);
	assert.equal((await open()).type, 'text/plain');
	type = 'application/pdf';
	assert.equal((await open()).csp, null);
});

test('a page’s framing and sandbox headers reach the runtime', async () => {
	let headers;
	const sw = start({ upstream: () => ({ headers: [['content-type', 'text/html'], ...headers], body: '<p><script>f()</script>' }) });
	const open = async (o) => {
		const res = await sw.fetch(at('https://a.test/d'), { mode: 'navigate', destination: 'iframe', clientId: '', referrer: at('https://evil.test/'), ...o });
		const text = await res.text();
		const cfg = /data-dy="([^"]*)"/.exec(text)?.[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&');
		return { status: res.status, csp: res.headers.get('content-security-policy'), text, cfg: cfg && JSON.parse(cfg) };
	};
	headers = [['x-frame-options', 'DENY']];
	assert.deepEqual((await open()).cfg.fa, [[]]);
	headers = [['content-security-policy', "frame-ancestors 'self' https://b.test"]];
	assert.deepEqual((await open()).cfg.fa, [["'self'", 'https://b.test']]);
	sw.cookie('seen=1', 'https://a.test/');
	headers = [['content-security-policy', 'sandbox allow-scripts']];
	const opaque = (await open()).cfg;
	assert.deepEqual([opaque.o, opaque.c], ['null', '']);
	headers = [['content-security-policy', 'sandbox allow-scripts allow-same-origin']];
	const own = (await open()).cfg;
	assert.deepEqual([own.o, own.c, own.fa], [undefined, 'seen=1', undefined]);
	headers = [['content-security-policy', 'sandbox']];
	const still = await open();
	assert.deepEqual([still.csp, still.cfg, still.status], ["script-src 'none'", undefined, 200]);
	headers.push(['x-frame-options', 'DENY']);
	sw.message({ dy: 'frame', u: 'https://a.test/d' });
	assert.equal((await open()).status, 502);
});

test('the relay and the worker’s own routes are no way around it for a page', async () => {
	const sw = start();
	for (const route of ['r?u=https%3A%2F%2Fbank.test', 'wt']) assert.equal((await sw.fetch(`${ORIGIN}/dynamo/${route}`, { headers: { 'x-dy': '%5B%5D' }, referrer: at('https://evil.test/') })).status, 404, route);
	assert.equal(sw.fetch(`${ORIGIN}/dynamo/client.js`), undefined);
	const data = (u) => sw.fetch(`${P}!/data?u=${encodeURIComponent(u)}`, { mode: 'navigate', destination: 'iframe', clientId: '' });
	for (const u of ['https://evil.test/ip', '/dynamo/r', 'blob:https://proxy.test/x']) assert.equal((await data(u)).status, 404, u);
	assert.equal((await data('data:text/html,x')).status, 200);
	assert.equal((await sw.fetch(`${P}!/log`)).status, 404);
	assert.equal((await sw.fetch(`${P}!/log`, { mode: 'navigate', destination: 'document' })).status, 200);
});

test('conduit with fallback: false sends the relay nothing', async () => {
	// (no page is there to give the worker a conduit port)
	for (const [conduit, relayed] of [['1', 1], [JSON.stringify({ fallback: false }), 0]]) {
		const sw = start({ query: `?conduit=${encodeURIComponent(conduit)}` });
		await sw.fetch(at('https://bank.test/'), { mode: 'navigate', destination: 'iframe', clientId: '' }).catch(() => {});
		assert.equal(sw.sent.length, relayed, conduit);
	}
});

// (a site's origin is a subdomain of the proxy's: here the engine's own stands
// for 127.0.0.1's site, under https://apex.test)
const isolation = () => {
	const prepared = [];
	return {
		prepared,
		apex: 'https://apex.test',
		site: 'a.test',
		prepare: async (s) => (prepared.push(s), `https://${s}.origin`),
		handover() {},
		handed: () => undefined,
	};
};
const tab = { mode: 'navigate', destination: 'iframe', clientId: '' };

test('isolation: a tab going to another site is sent to its origin before anything is asked', async () => {
	const iso = isolation();
	const sw = start({ isolation: iso });
	const res = await sw.fetch(at('https://www.b.test/login'), { ...tab, method: 'POST', referrer: 'https://apex.test/' });
	assert.equal(res.status, 307);
	assert.equal(res.headers.get('location'), 'https://b.test.origin/dynamo/~/https:www.b.test/login');
	assert.deepEqual(iso.prepared, ['b.test']);
	assert.equal(sw.sent.length, 0);
});

test('isolation: a frame sent here from elsewhere is asked for once the host says it is its own', async () => {
	const sw = start({ isolation: isolation() });
	const url = at('https://a.test/transfer');
	for (const referrer of ['https://other.origin/', '']) {
		const page = await (await sw.fetch(url, { ...tab, referrer })).text();
		assert.match(page, /dy:'confirm'/, referrer);
	}
	assert.equal(sw.sent.length, 0);
	// (a token nobody was given opens nothing)
	assert.equal(sw.engine().confirm('guessed'), false);
	const page = await (await sw.fetch(url, { ...tab, referrer: '' })).text();
	assert.equal(sw.engine().confirm(/token:"([^"]+)"/.exec(page)[1]), true);
	await sw.fetch(url, { ...tab, referrer: url });
	assert.equal(sw.sent.length, 1);
	// what it was sent with is what counts: nobody's, so not a same-site request
	assert.equal(sw.sent[0].headers.get('sec-fetch-site'), 'cross-site');
});

test('isolation: the host page and this origin need no word', async () => {
	for (const referrer of ['https://apex.test/', at('https://a.test/')]) {
		const sw = start({ isolation: isolation() });
		await sw.fetch(at('https://a.test/x'), { ...tab, referrer });
		assert.equal(sw.sent.length, 1, referrer);
	}
});

// what the worker answers to a {dy:'jar'} from a client at `url`, or null
const jar = async (sw, url, op, arg) => {
	let answer = null;
	let done;
	sw.listeners.message({ data: { dy: 'jar', op, arg }, source: { id: 'h', url }, ports: [{ postMessage: (r) => (answer = r) }], waitUntil: (p) => (done = p) });
	await done;
	return answer;
};

test('every cookie is read and written by the host page alone, where it asked', async () => {
	const sw = start({ query: '?cookies=1' });
	const given = [
		{ name: 'sid', value: 'x', domain: 'a.test', httpOnly: true },
		{ name: 'evil', value: 'x; Domain=b.test', domain: 'a.test' },
		{ name: 'wide', value: 'x', domain: 'com' },
		{ name: '__Host-no', value: 'x', domain: 'a.test', path: '/p', secure: true },
	];
	assert.equal(await jar(sw, `${ORIGIN}/`, 'set', given), 2); // `wide` becomes host-only on "com"
	assert.deepEqual((await jar(sw, `${ORIGIN}/app`, 'list')).map((c) => [c.name, c.domain, c.hostOnly, c.httpOnly]), [['sid', 'a.test', false, true], ['wide', 'com', true, false]]);
	// a proxied page, one with no http URL, and another origin's
	for (const url of [at('https://a.test/'), 'about:blank', 'about:srcdoc', `blob:${ORIGIN}/1`, 'https://other.test/', ''])
		assert.equal(await jar(sw, url, 'list'), null, url);
	assert.equal(await jar(start(), `${ORIGIN}/`, 'list'), null, 'not asked for');
	await jar(sw, `${ORIGIN}/`, 'set', [{ name: 'sid', value: '', domain: 'a.test', expires: 0 }]);
	await jar(sw, `${ORIGIN}/`, 'clear', 'com');
	assert.deepEqual(await jar(sw, `${ORIGIN}/`, 'list'), []);
});
