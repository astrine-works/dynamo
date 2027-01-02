import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, get as httpGet, request as httpRequest } from 'node:http';
import { createSecureServer } from 'node:http2';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { dynamo, isPrivate } from '../server/index.js';
import { createSealer } from '../server/seal.js';
import { createUpstream } from '../server/upstream.js';
import { createCodec } from '../src/shared/url.js';
import { createSeal } from '../src/sw/seal.js';
import { createTransport } from '../src/sw/transport.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

test('relay over http and over the mux', async () => {
	const big = 'x'.repeat(300000);
	const upstream = createServer((req, res) => {
		if (req.url === '/gz') {
			res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'set-cookie': 'a=1' });
			return res.end(gzipSync(Buffer.from(`hello ${req.headers.cookie ?? ''}`)));
		}
		if (req.url === '/redirect') {
			res.writeHead(302, { location: '/gz' });
			return res.end();
		}
		if (req.url === '/big') return res.end(big);
		if (req.method === 'POST') {
			let b = '';
			req.on('data', (c) => (b += c));
			return req.on('end', () => res.end(`got ${b}`));
		}
		res.end('ok');
	});
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	proxy.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(proxy);
	const base = `127.0.0.1:${port}/dynamo/`;
	const target = (p) => `http://127.0.0.1:${up}${p}`;

	for (const mode of ['http', 'mux']) {
		const t = createTransport({ relay: `http://${base}r`, mux: `ws://${base}m`, mode });
		const get = (p, extra = {}) => t.request(target(p), { method: 'GET', keyed: [['cookie', 'c=2']], loose: [], cache: 'no-store', ...extra });
		const r = await get('/gz');
		assert.equal(r.status, 200, mode);
		assert.equal(new TextDecoder().decode(await r.arrayBuffer()), 'hello c=2', mode);
		assert.ok(r.headers.some(([k, v]) => k.toLowerCase() === 'set-cookie' && v === 'a=1'), `${mode} set-cookie`);
		const red = await get('/redirect');
		assert.equal(red.status, 302, `${mode} redirects come back as they are`);
		const b = await get('/big');
		assert.equal((await b.arrayBuffer()).byteLength, big.length, `${mode} big body`);
		const post = await t.request(target('/post'), { method: 'POST', keyed: [], loose: [], body: new TextEncoder().encode('abc').buffer, cache: 'no-store' });
		assert.equal(new TextDecoder().decode(await post.arrayBuffer()), 'got abc', `${mode} post`);
		// many at once
		const all = await Promise.all(Array.from({ length: 40 }, () => get('/')));
		for (const x of all) assert.equal(new TextDecoder().decode(await x.arrayBuffer()), 'ok');
		t.close();
	}
	dy.close();
	proxy.closeAllConnections();
	proxy.close();
	upstream.close();
});

test('upstream response headers over 16 KB get through', async (t) => {
	const csp = `default-src ${'a'.repeat(40000)}`;
	const upstream = createServer((req, res) => res.writeHead(200, { 'content-security-policy': csp }).end('ok'));
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	t.after(() => {
		dy.close();
		proxy.close();
		upstream.close();
	});
	const url = `http://127.0.0.1:${port}/dynamo/r?u=${encodeURIComponent(`http://127.0.0.1:${up}/`)}`;
	// (the relay repeats them in x-dy-h, so this client needs the room too)
	const r = await new Promise((resolve, reject) => httpGet(url, { maxHeaderSize: 1 << 20, headers: { 'x-dy': '%5B%5D' } }, resolve).on('error', reject));
	assert.equal(r.statusCode, 200);
	assert.ok(decodeURIComponent(r.headers['x-dy-h']).includes(csp));
	// (the HTTP cache gives it only to whoever knows the worker's secret)
	assert.ok(r.headers.vary.split(', ').includes('x-dy-k'));
	r.resume();
});

test('private addresses are refused by default', async () => {
	const dy = dynamo();
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	const r = await fetch(`http://127.0.0.1:${port}/dynamo/r?u=${encodeURIComponent('http://127.0.0.1:1/')}`, { headers: { 'x-dy': '%5B%5D' } });
	assert.equal(r.status, 403);
	dy.close();
	proxy.close();
});

// <object> and <embed> never reach a service worker: answering them with the
// page that registers one and reloads looped for ever
test('a document for object or embed is served inert, not the register-and-reload page', async (t) => {
	const upstream = createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end('<!doctype html><a href="http://other.example/x">x</a><img src="/i.png"><p>inside</p>');
	});
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	t.after(() => {
		dy.close();
		for (const s of [proxy, upstream]) {
			s.closeAllConnections();
			s.close();
		}
	});
	// (fetch() writes Sec-Fetch-Mode itself)
	const get = (dest) =>
		new Promise((resolve, reject) => {
			httpGet(`http://127.0.0.1:${port}/dynamo/~/http:127.0.0.1:${up}/`, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest } }, (res) => {
				let text = '';
				res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => resolve({ headers: res.headers, text }));
			}).on('error', reject);
		});
	assert.match((await get('document')).text, /serviceWorker\.register/);
	for (const dest of ['object', 'embed']) {
		const r = await get(dest);
		const html = r.text;
		assert.match(html, /<p>inside<\/p>/, dest);
		assert.doesNotMatch(html, /serviceWorker|href="http:\/\/other|dynamo\.invalid/, dest);
		assert.match(html, /href="\/dynamo\/~\/http:other\.example\/x"/, dest);
		assert.match(r.headers['content-security-policy'], /script-src 'none'/, dest);
	}
});

/** a dynamo server and the site behind it, both gone when the test is */
async function proxied(t, handler, opts = { allowPrivate: true }) {
	const upstream = createServer(handler);
	const up = await listen(upstream);
	const dy = dynamo({ impersonate: false, ...opts });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	proxy.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(proxy);
	const sockets = new Set();
	for (const s of [proxy, upstream]) s.on('connection', (c) => sockets.add(c));
	t.after(() => {
		dy.close();
		for (const c of sockets) c.destroy();
		proxy.close();
		upstream.close();
	});
	const base = `127.0.0.1:${port}/dynamo/`;
	return {
		up,
		port,
		upstream,
		base,
		target: (p) => `http://127.0.0.1:${up}${p}`,
		transport: (mode) => createTransport({ relay: `http://${base}r`, mux: `ws://${base}m`, mode }),
	};
}

/** a GET with exactly these headers (fetch() adds Sec-Fetch of its own) */
const rawGet = (port, path, headers = {}) =>
	new Promise((resolve, reject) => {
		httpGet({ host: '127.0.0.1', port, path, headers }, (res) => {
			let text = '';
			res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
		}).on('error', reject);
	});

/** a WebSocket handshake by hand; `closed` when the server hangs up instead of answering */
const rawUpgrade = (port, path, headers = { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }) =>
	new Promise((resolve) => {
		const req = httpRequest({ host: '127.0.0.1', port, path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', ...headers } });
		req.on('upgrade', (res, socket, head) => resolve({ socket, head }));
		req.on('response', (res) => resolve({ status: res.statusCode }));
		req.on('error', () => resolve({ closed: true }));
		req.end();
	});

const text = async (r) => new TextDecoder().decode(await r.arrayBuffer());
const get = (t, url, extra = {}) => t.request(url, { method: 'GET', keyed: [], loose: [], cache: 'no-store', ...extra });

test('the relay answers the worker’s fetches only: no navigation gets a site’s document', async (t) => {
	const p = await proxied(t, (req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<script>steal(document.cookie)</script>'));
	const path = `/dynamo/r?u=${encodeURIComponent(p.target('/'))}`;
	for (const headers of [{}, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }, { 'sec-fetch-mode': 'navigate', 'x-dy': '%5B%5D' }]) {
		const r = await rawGet(p.port, path, headers);
		assert.equal(r.status, 403, JSON.stringify(headers));
		assert.doesNotMatch(r.text, /steal/);
	}
	const r = await rawGet(p.port, path, { 'x-dy': '%5B%5D', 'sec-fetch-mode': 'same-origin' });
	assert.equal(r.status, 200);
	// (a copy of it rendered all the same is inert)
	assert.equal(r.headers['content-security-policy'], 'sandbox');
});

test('a direct response cannot run as a document of the proxy’s origin', async (t) => {
	const types = { '/page': 'text/html', '/missing': 'text/html', '/svg': 'image/svg+xml', '/list': 'text/javascript, text/html', '/js': 'application/javascript; charset=utf-8', '/pdf': 'application/pdf' };
	const p = await proxied(t, (req, res) => {
		const type = types[req.url];
		res.writeHead(req.url === '/missing' ? 404 : 200, type ? { 'content-type': type } : {}).end('<script>steal()</script>');
	});
	const direct = (path, headers) => rawGet(p.port, `/dynamo/~/http:127.0.0.1:${p.up}${path}`, headers);
	// no Sec-Fetch (an older browser, an insecure context): navigations arrive here
	for (const path of ['/page', '/missing', '/svg', '/list', '/notype']) assert.equal((await direct(path)).headers['content-security-policy'], 'sandbox', path);
	// an <object>'s error page is not rewritten, and not left to run either
	const error = await direct('/missing', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object' });
	assert.equal(error.headers['content-security-policy'], 'sandbox');
	// a worker's script is refused under a sandbox, and so is the PDF viewer
	for (const path of ['/js', '/pdf']) {
		const r = await direct(path);
		assert.equal(r.status, 200);
		assert.equal(r.headers['content-security-policy'], undefined, path);
		assert.equal(r.text, '<script>steal()</script>');
	}
});

test('every spelling of a private address is refused; public ones are not private', async (t) => {
	for (const ip of ['::ffff:7f00:1', '::ffff:a00:1', '0:0:0:0:0:ffff:c0a8:101', '::7f00:1', '::', 'fe80::1%eth0', 'fd00::1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '127.0.0.1', '100.64.0.1', '198.18.0.1', '255.255.255.255', 'not an address'])
		assert.equal(isPrivate(ip), true, ip);
	for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:808:808', '64:ff9b::808:808']) assert.equal(isPrivate(ip), false, ip);

	let hits = 0;
	const p = await proxied(
		t,
		(req, res) => {
			hits++;
			res.end('secret');
		},
		{},
	);
	const mux = p.transport('mux');
	for (const host of ['127.0.0.1', '0x7f.1', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[64:ff9b::7f00:1]']) {
		const url = `http://${host}:${p.up}/`;
		const r = await rawGet(p.port, `/dynamo/r?u=${encodeURIComponent(url)}`, { 'x-dy': '%5B%5D' });
		assert.equal(r.status, 403, host);
		await assert.rejects(get(mux, url), /private address/, host);
	}
	// a name is checked when it resolves
	await assert.rejects(get(p.transport('http'), `http://localhost:${p.up}/`), /private address/);
	for (const host of ['127.0.0.1', '[::ffff:7f00:1]', 'localhost']) {
		const r = await rawUpgrade(p.port, `/dynamo/w?u=${encodeURIComponent(`ws://${host}:${p.up}/`)}`);
		assert.equal(r.closed, true, `websocket to ${host}`);
	}
	assert.equal(hits, 0);
	mux.close();
});

test('header text goes upstream as UTF-8 bytes, and no metadata can bring the server down', async (t) => {
	let seen;
	const p = await proxied(t, (req, res) => {
		seen = req.headers;
		res.end('ok');
	});
	let upgraded;
	p.upstream.on('upgrade', (req, socket) => {
		upgraded = req.headers;
		socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
	});
	// a cookie script set (text) beside one the server set (its bytes, latin-1)
	const keyed = [['cookie', 'a=€ß😀; b=\xc3\xa9'], ['x-note', 'п\r\nx-injected: 1'], ['bad name', 'x']];
	const bytes = Buffer.concat([Buffer.from('a=€ß😀;'), Buffer.from(' b=é')]);
	for (const mode of ['http', 'mux']) {
		const tr = p.transport(mode);
		seen = null;
		assert.equal(await text(await get(tr, p.target('/'), { keyed })), 'ok', mode);
		assert.deepEqual(Buffer.from(seen.cookie, 'latin1'), bytes, mode);
		assert.equal(Buffer.from(seen['x-note'], 'latin1').toString(), 'п x-injected: 1', mode);
		assert.equal(seen['x-injected'], undefined);
		tr.close();
	}

	const path = `/dynamo/r?u=${encodeURIComponent(p.target('/'))}`;
	for (const meta of [[1], [['a']], [['a', 1]], { a: 1 }, 'x', null]) {
		const r = await rawGet(p.port, path, { 'x-dy': encodeURIComponent(JSON.stringify(meta)) });
		assert.equal(r.status, 400, JSON.stringify(meta));
	}
	assert.equal((await rawGet(p.port, path, { 'x-dy': '%' })).status, 400);
	assert.equal((await rawGet(p.port, path, { 'x-dy': '%5B%5D', 'x-dy-n': '%5B1%5D' })).status, 400);

	const ws = new WebSocket(`ws://${p.base}m`);
	ws.binaryType = 'arraybuffer';
	await new Promise((resolve) => (ws.onopen = resolve));
	const u = p.target('/');
	const bad = [null, 5, {}, { u, h: [1] }, { u, h: 5 }, { u, m: 5 }, { u, m: 'GE T' }, { u, m: 'CONNECT' }];
	const answers = new Map();
	const all = new Promise((resolve) => {
		ws.onmessage = (e) => {
			const b = Buffer.from(e.data);
			answers.set(b.readUInt32BE(1), b[0]);
			if (answers.size === bad.length) resolve();
		};
	});
	bad.forEach((meta, i) => {
		for (const [type, payload] of [[1, JSON.stringify(meta)], [3, '']]) {
			const head = Buffer.alloc(5);
			head[0] = type;
			head.writeUInt32BE(i + 1, 1);
			ws.send(Buffer.concat([head, Buffer.from(payload)]));
		}
	});
	await all;
	assert.deepEqual([...answers.values()], bad.map(() => 7)); // ERR
	ws.close();

	const target = encodeURIComponent(p.target('/').replace('http', 'ws'));
	await fetch(`http://${p.base}wt`, { method: 'POST', headers: { 'x-dy': '1' }, body: JSON.stringify({ t: 'bytes', url: p.target('/').replace('http', 'ws'), cookie: 'a=€' }) });
	const r = await rawUpgrade(p.port, `/dynamo/w?u=${target}&t=bytes&o=${encodeURIComponent('http://ü.test')}`);
	assert.ok(r.socket);
	r.socket.destroy();
	assert.deepEqual(Buffer.from(upgraded.cookie, 'latin1'), Buffer.from('a=€'));
	assert.equal((await rawUpgrade(p.port, `/dynamo/w?u=${target}`, {})).closed, true); // no key
	assert.equal(await text(await get(p.transport('http'), u)), 'ok');
});

test('a WebSocket’s cookie comes from the worker, for the URL it named only', async (t) => {
	const p = await proxied(t, (req, res) => res.end('ok'));
	let seen;
	p.upstream.on('upgrade', (req, socket) => {
		seen = req.headers;
		socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
	});
	const url = (path) => p.target(path).replace('http', 'ws');
	const grant = (ticket, path, headers = { 'x-dy': '1' }) =>
		fetch(`http://${p.base}wt`, { method: 'POST', headers, body: JSON.stringify({ t: ticket, url: url(path), cookie: 'sid=1', origin: 'https://real.test' }) });
	const open = async (path, ticket) => {
		seen = null;
		const r = await rawUpgrade(p.port, `/dynamo/w?u=${encodeURIComponent(url(path))}&o=https%3A%2F%2Fpage.test&c=own%3D1&t=${ticket}`);
		r.socket?.destroy();
		return [seen.cookie, seen.origin];
	};
	assert.equal((await grant('first', '/', {})).status, 403);
	await grant('first', '/');
	assert.deepEqual(await open('/', 'first'), ['sid=1', 'https://real.test']);
	// the upgrade may get there first
	const early = open('/', 'second');
	await new Promise((r) => setTimeout(r, 100));
	await grant('second', '/');
	assert.deepEqual(await early, ['sid=1', 'https://real.test']);
	// a ticket is for its URL: what the page asks for elsewhere gets nothing
	await grant('third', '/');
	assert.deepEqual(await open('/elsewhere', 'third'), [undefined, 'https://page.test']);
});

test("a WebSocket handshake goes out as the browser wrote it, for the real host and the page's origin", async (t) => {
	const p = await proxied(t, (req, res) => res.end());
	let sent;
	p.upstream.on('upgrade', (req, socket) => {
		sent = req.rawHeaders;
		socket.end('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
	});
	const path = `/dynamo/w?u=${encodeURIComponent(`ws://127.0.0.1:${p.up}/`)}&o=https%3A%2F%2Fpage.test`;
	await rawUpgrade(p.port, path, {
		Host: 'proxy.test',
		'User-Agent': 'Mozilla/5.0 Firefox/150.0',
		Accept: '*/*',
		Origin: 'http://proxy.test',
		Authorization: 'Basic cHJveHk6c2VjcmV0',
		Cookie: 'proxys=own',
		'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
		'Sec-Fetch-Site': 'same-origin',
	});
	const names = sent.filter((_, i) => i % 2 === 0);
	// (connection, upgrade and version are the test client's own, written first)
	assert.deepEqual(names.slice(3), ['Host', 'User-Agent', 'Accept', 'Origin', 'Sec-WebSocket-Key', 'Sec-Fetch-Site']);
	const value = (name) => sent[sent.indexOf(name) + 1];
	assert.equal(value('Host'), `127.0.0.1:${p.up}`);
	assert.equal(value('Origin'), 'https://page.test');
	assert.equal(value('Sec-Fetch-Site'), 'cross-site');
});

test('the timeout ends an unanswered request, not a quiet response or socket', async (t) => {
	const p = await proxied(
		t,
		(req, res) => {
			if (req.url === '/never') return;
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('one\n');
			setTimeout(() => res.end('two\n'), 600);
		},
		{ allowPrivate: true, timeout: 200 },
	);
	p.upstream.on('upgrade', (req, socket) => {
		socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
		setTimeout(() => socket.end('late'), 600);
	});
	for (const mode of ['http', 'mux']) {
		const tr = p.transport(mode);
		assert.equal(await text(await get(tr, p.target('/quiet'))), 'one\ntwo\n', mode);
		await assert.rejects(get(tr, p.target('/never')), /upstream/, mode);
		tr.close();
	}
	const { socket, head } = await rawUpgrade(p.port, `/dynamo/w?u=${encodeURIComponent(p.target('/').replace('http', 'ws'))}`);
	let got = head.toString();
	socket.on('data', (d) => (got += d));
	await new Promise((resolve) => socket.on('end', resolve).on('close', resolve));
	assert.equal(got, 'late');
	socket.destroy();
});

const openssl = spawnSync('openssl', ['version']).status === 0;
test('the same over HTTP/2: a quiet stream outlives the timeout', { skip: openssl ? false : 'no openssl for a certificate' }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'dy-'));
	t.after(() => rmSync(dir, { recursive: true }));
	const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
	execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
	const server = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) });
	server.on('stream', (stream) => {
		stream.respond({ ':status': 200 });
		stream.write('one\n');
		setTimeout(() => stream.end('two\n'), 600);
	});
	const port = await listen(server);
	const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
	const session = new Promise((resolve) => server.on('session', resolve));
	t.after(async () => {
		if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
		(await session).destroy();
		server.close();
	});
	const upstream = createUpstream({ timeout: 200 });
	const body = await new Promise((resolve, reject) => {
		const up = upstream(new URL(`https://127.0.0.1:${port}/`), 'GET', {});
		up.on('error', reject);
		up.on('response', (r) => {
			assert.ok(r.session, 'over h2');
			let s = '';
			r.on('data', (d) => (s += d)).on('end', () => resolve(s)).on('error', reject);
		});
		up.end();
	});
	assert.equal(body, 'one\ntwo\n');
});

/** a local HTTP/2 origin with a throwaway certificate, gone when the test is */
async function h2Origin(t, onStream) {
	const dir = mkdtempSync(join(tmpdir(), 'dy-'));
	t.after(() => rmSync(dir, { recursive: true }));
	const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
	execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
	const server = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert), maxSessionMemory: 1000 });
	server.on('stream', onStream);
	const sessions = new Set();
	server.on('session', (s) => sessions.add(s));
	const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
	t.after(() => {
		if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
		for (const s of sessions) s.destroy();
		server.close();
	});
	return listen(server);
}

// Node's default windows (64 KB) cap a response at 64 KB per round trip
test('HTTP/2 upstream sessions offer windows larger than the 64 KB default', { skip: openssl ? false : 'no openssl for a certificate' }, async (t) => {
	const seen = new Promise((resolve) => {
		h2Origin(t, (stream) => {
			const { session } = stream;
			// (the window update for the connection may still be on its way)
			setTimeout(() => {
				resolve({ stream: session.remoteSettings.initialWindowSize, session: session.state.remoteWindowSize });
				stream.respond({ ':status': 200 });
				stream.end();
			}, 100);
		}).then((port) => {
			const up = createUpstream({ timeout: 2000 })(new URL(`https://127.0.0.1:${port}/`), 'GET', {});
			up.on('response', (r) => r.resume());
			up.end();
		});
	});
	const windows = await seen;
	assert.ok(windows.stream >= 1024 * 1024, `stream window ${windows.stream}`);
	assert.ok(windows.session >= 4 * 1024 * 1024, `connection window ${windows.session}`);
});

// what waits unread counts against Node's session memory, 10 MB by default
test('HTTP/2 responses nobody reads do not stall the next request to the origin', { skip: openssl ? false : 'no openssl for a certificate' }, async (t) => {
	const big = Buffer.alloc(4 * 1024 * 1024);
	const port = await h2Origin(t, (stream, headers) => {
		stream.on('error', () => {});
		stream.respond({ ':status': 200 });
		stream.end(headers[':path'] === '/big' ? big : 'ok');
	});
	const upstream = createUpstream({ timeout: 2000 });
	const get = (path) =>
		new Promise((resolve, reject) => {
			const up = upstream(new URL(`https://127.0.0.1:${port}${path}`), 'GET', {});
			up.on('error', reject);
			up.on('response', resolve);
			up.end();
		});
	for (let i = 0; i < 12; i++) await get('/big');
	const r = await get('/small');
	let body = '';
	for await (const chunk of r) body += chunk;
	assert.equal(body, 'ok');
});

// the page a navigation gets when no worker answered it, run as the browser would
test('the Loading page keeps the host page’s worker, and registers one only when there is none', async (t) => {
	const p = await proxied(t, (req, res) => res.end());
	const r = await rawGet(p.port, `/dynamo/~/http:127.0.0.1:${p.up}/`, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
	const script = /<script>([\s\S]*)<\/script>/.exec(r.text)[1];
	const origin = `http://127.0.0.1:${p.port}`;
	const run = async (existing) => {
		const calls = [];
		await new Promise((resolve) => {
			const serviceWorker = {
				getRegistration: async () => existing && { scope: origin + existing },
				register: async (url, o) => calls.push([url, o.scope]),
				ready: Promise.resolve(),
			};
			new Function('navigator', 'location', script)({ serviceWorker }, { href: `${origin}/dynamo/~/http:x.test/`, reload: resolve });
		});
		return calls;
	};
	assert.deepEqual(await run('/dynamo/~/'), []); // `sw.js?conduit=1` stays
	assert.deepEqual(await run(null), [['/dynamo/sw.js', '/dynamo/~/']]);
	// an app's own worker over the whole origin is not dynamo's
	assert.deepEqual(await run('/'), [['/dynamo/sw.js', '/dynamo/~/']]);
});

// Chrome sends an about:blank frame's requests past the service worker: what
// it runs and applies there has to come out as the worker would have sent it
test('a script or stylesheet asked for without the worker is rewritten', async (t) => {
	const p = await proxied(t, (req, res) => {
		if (req.url === '/s.js') return res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip' }).end(gzipSync('if (w === window.top) done()'));
		// Shift_JIS: 0x95 0x5C is one character, its second byte a backslash
		if (req.url === '/sjis.js') return res.writeHead(200, { 'content-type': 'text/javascript; charset=shift_jis' }).end(Buffer.from([0x78, 0x3d, 0x22, 0x95, 0x5c, 0x22, 0x3b, 0x74, 0x3d, 0x77, 0x2e, 0x74, 0x6f, 0x70]));
		if (req.url === '/s.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('a{background:url(https://cdn.example/a.png)}');
		return res.writeHead(200, { 'content-type': 'application/json' }).end('{"top":1}');
	});
	const fetched = (codec, path, dest) =>
		new Promise((resolve, reject) => {
			const url = codec === 'xor' ? createCodec({ prefix: '/dynamo/~/', origin: 'http://dynamo.invalid', codec }).path(p.target(path)) : `/dynamo/~/http:127.0.0.1:${p.up}${path}`;
			httpGet({ host: '127.0.0.1', port: p.port, path: url, headers: { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': dest } }, (res) => {
				const chunks = [];
				res.on('data', (d) => chunks.push(d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			}).on('error', reject);
		});
	for (const codec of ['plain', 'xor']) {
		const script = await fetched(codec, '/s.js', 'script');
		assert.equal(script.status, 200);
		assert.equal(script.headers['content-encoding'], undefined);
		assert.equal(script.body.toString(), 'if (w === window.$dy$top) done()');
	}
	const sjis = await fetched('plain', '/sjis.js', 'script');
	assert.deepEqual([...sjis.body.subarray(0, 7)], [0x78, 0x3d, 0x22, 0x95, 0x5c, 0x22, 0x3b]);
	assert.match(sjis.body.subarray(7).toString('latin1'), /\$dy\$top/);
	const style = await fetched('plain', '/s.css', 'style');
	assert.match(style.body.toString(), /url\(["']?\/dynamo\/~\/https:cdn\.example\/a\.png/);
	// data is data, whatever it looks like
	assert.equal((await fetched('plain', '/data', 'empty')).body.toString(), '{"top":1}');
});

test('a rewritten script or stylesheet is compressed as the browser asks', async (t) => {
	const bodies = { '/s.js': 'if (w === window.top) done();\n'.repeat(200), '/s.css': 'a{background:url(https://cdn.example/a.png)}\n'.repeat(200), '/tiny.js': 't = window.top' };
	const p = await proxied(t, (req, res) => res.writeHead(200, { 'content-type': req.url.endsWith('.css') ? 'text/css' : 'text/javascript' }).end(bodies[req.url]));
	const fetched = (path, dest, ae) =>
		new Promise((resolve, reject) => {
			const headers = { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': dest, ...(ae && { 'accept-encoding': ae }) };
			httpGet({ host: '127.0.0.1', port: p.port, path: `/dynamo/~/http:127.0.0.1:${p.up}${path}`, headers }, (res) => {
				const chunks = [];
				res.on('data', (d) => chunks.push(d)).on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
			}).on('error', reject);
		});
	const plain = await fetched('/s.js', 'script');
	assert.equal(plain.headers['content-encoding'], undefined);
	assert.match(plain.headers.vary, /accept-encoding/);
	assert.match(plain.body.toString(), /\$dy\$top/);
	for (const [ae, coding, decode] of [
		['gzip, deflate, br', 'br', brotliDecompressSync],
		['gzip, deflate', 'gzip', gunzipSync],
		['br;q=0, gzip', 'gzip', gunzipSync],
		['br;q=0.1, gzip;q=0.9', 'gzip', gunzipSync],
	]) {
		const r = await fetched('/s.js', 'script', ae);
		assert.equal(r.headers['content-encoding'], coding, ae);
		assert.equal(Number(r.headers['content-length']), r.body.length);
		assert.ok(r.body.length < plain.body.length / 4);
		assert.deepEqual(decode(r.body), plain.body);
	}
	assert.equal((await fetched('/s.js', 'script', 'gzip;q=0, br;q=0')).headers['content-encoding'], undefined);
	assert.equal((await fetched('/tiny.js', 'script', 'br')).headers['content-encoding'], undefined);
	const style = await fetched('/s.css', 'style', 'br');
	assert.equal(style.headers['content-encoding'], 'br');
	assert.match(brotliDecompressSync(style.body).toString(), /\/dynamo\/~\/https:cdn\.example\/a\.png/);
});

/** a TCP hop in front of `port` that keeps every byte both ways, as a proxy ending TLS would see them */
async function tap(port) {
	const seen = [];
	const server = createTcpServer((client) => {
		const onward = connect(port, '127.0.0.1');
		client.on('data', (c) => seen.push(c)).pipe(onward);
		onward.on('data', (c) => seen.push(c)).pipe(client);
		client.on('error', () => onward.destroy());
		onward.on('error', () => client.destroy());
	});
	return { port: await listen(server), server, text: () => Buffer.concat(seen).toString('latin1') };
}

test('what sits between the worker and the server reads no URL, header or body', async (t) => {
	const upstream = createServer((req, res) => {
		let b = '';
		req.on('data', (c) => (b += c));
		req.on('end', () => {
			res.writeHead(200, { 'content-type': 'text/x-very-private', 'set-cookie': 'session=HUSHHUSH', 'content-encoding': 'gzip' });
			res.end(gzipSync(`REPLYSECRET ${req.headers.cookie} ${req.headers.referer} ${b}`));
		});
	});
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	proxy.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const hop = await tap(await listen(proxy));
	const base = `127.0.0.1:${hop.port}/dynamo/`;
	t.after(() => {
		dy.close();
		proxy.closeAllConnections();
		proxy.close();
		hop.server.close();
		upstream.close();
	});
	for (const mode of ['http', 'mux']) {
		const transport = createTransport({ relay: `http://${base}r`, mux: `ws://${base}m`, mode });
		const res = await transport.request(`http://127.0.0.1:${up}/HIDDENPATH?q=HIDDENQUERY`, {
			method: 'POST',
			keyed: [['cookie', 'auth=KEYEDSECRET']],
			loose: [['referer', 'https://REFERERSECRET.example/']],
			body: new TextEncoder().encode('PASSWORDSECRET').buffer,
			cache: 'no-store',
		});
		assert.equal(new TextDecoder().decode(await res.arrayBuffer()), 'REPLYSECRET auth=KEYEDSECRET https://REFERERSECRET.example/ PASSWORDSECRET', mode);
		assert.ok(res.headers.some(([k, v]) => k === 'set-cookie' && v === 'session=HUSHHUSH'), mode);
		transport.close();
	}
	const wire = hop.text();
	for (const secret of ['HIDDENPATH', 'HIDDENQUERY', 'KEYEDSECRET', 'REFERERSECRET', 'PASSWORDSECRET', 'REPLYSECRET', 'HUSHHUSH', 'very-private']) assert.ok(!wire.includes(secret), secret);
});

test('a restarted server is asked for its new key, over http and over the mux', async (t) => {
	const upstream = createServer((req, res) => {
		let b = '';
		req.on('data', (c) => (b += c));
		req.on('end', () => res.end(`${req.method} ${b}`));
	});
	const up = await listen(upstream);
	let dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	proxy.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const base = `127.0.0.1:${await listen(proxy)}/dynamo/`;
	t.after(() => {
		dy.close();
		proxy.closeAllConnections();
		proxy.close();
		upstream.close();
	});
	for (const mode of ['http', 'mux']) {
		const transport = createTransport({ relay: `http://${base}r`, mux: `ws://${base}m`, mode });
		const post = async () => {
			const res = await transport.request(`http://127.0.0.1:${up}/`, { method: 'POST', keyed: [], loose: [], body: new TextEncoder().encode('once').buffer, cache: 'no-store' });
			return new TextDecoder().decode(await res.arrayBuffer());
		};
		// (over the mux, the socket opened after the restart meets the old key)
		if (mode === 'http') assert.equal(await post(), 'POST once');
		else await transport.request(`http://127.0.0.1:${up}/`, { method: 'GET', keyed: [], loose: [], cache: 'no-store' }).then((r) => r.arrayBuffer()), transport.close(), await new Promise((r) => setTimeout(r, 100));
		dy.close();
		dy = dynamo({ allowPrivate: true });
		assert.equal(await post(), 'POST once', mode);
		transport.close();
	}
});

test('servers given the same secret accept each other’s clients', async () => {
	const [a, b, c] = [createSealer('shared'), createSealer('shared'), createSealer('other')];
	assert.deepEqual(a.publicKey, b.publicKey);
	assert.notDeepEqual(a.publicKey, c.publicKey);
});

test('a sealed body cut short is an error, not a shorter body', async (t) => {
	const sealer = createSealer();
	const proxyKey = createServer((req, res) => res.end(sealer.publicKey));
	const port = await listen(proxyKey);
	t.after(() => proxyKey.close());
	const client = await createSeal({ url: `http://127.0.0.1:${port}/k` }).session();
	const stream = sealer.session(client.id).body();
	const chunks = [];
	stream.on('data', (c) => chunks.push(c));
	const ended = new Promise((r) => stream.on('end', r));
	stream.end(Buffer.alloc(200_000, 'x'));
	await ended;
	const whole = Buffer.concat(chunks);
	const open = async (bytes) => (await new Response(new Response(bytes).body.pipeThrough(client.body())).arrayBuffer()).byteLength;
	assert.equal(await open(whole), 200_000);
	// (without its last record: 4 bytes of length and an empty record's tag)
	await assert.rejects(open(whole.subarray(0, whole.length - 20)));
});

test('another site cannot load through the proxied URLs', async (t) => {
	let asked = 0;
	const upstream = createServer((req, res) => res.end(`${++asked}`));
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true, origins: ['https://app.example.com'] });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	t.after(() => {
		dy.close();
		proxy.closeAllConnections();
		proxy.close();
		upstream.close();
	});
	const get = (headers) =>
		new Promise((resolve) => httpGet(`http://127.0.0.1:${port}/dynamo/~/http:127.0.0.1:${up}/`, { headers }, (res) => res.resume().on('end', () => resolve(res.statusCode))));
	const own = `http://127.0.0.1:${port}/dynamo/~/http:x.test/`;
	const image = { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' };

	for (const headers of [
		{ ...image, 'sec-fetch-site': 'cross-site' },
		{ ...image, 'sec-fetch-site': 'cross-site', referer: 'https://other.test/' },
		{ ...image, 'sec-fetch-site': 'same-site', referer: `http://127.0.0.1:${port + 1}/` },
		{ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object' },
	])
		assert.equal(await get(headers), 403, JSON.stringify(headers));
	assert.equal(asked, 0);

	for (const headers of [
		{},
		{ ...image, 'sec-fetch-site': 'same-origin' },
		{ ...image, 'sec-fetch-site': 'none' },
		{ ...image, 'sec-fetch-site': 'cross-site', referer: own }, // a sandboxed frame
		{ ...image, 'sec-fetch-site': 'cross-site', referer: 'https://app.example.com/' },
	])
		assert.equal(await get(headers), 200, JSON.stringify(headers));
	assert.equal(asked, 5);

	// (a link from elsewhere still opens: the page that loads the worker fetches nothing)
	assert.equal(await get({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }), 200);
	assert.equal(asked, 5);
});
