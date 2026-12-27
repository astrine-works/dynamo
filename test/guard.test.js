// What the server refuses to do for a stranger: connect to what is not public,
// answer another site's page, hold more than it has room for, or stop for one.
import assert from 'node:assert/strict';
import { createServer, get as httpGet, request as httpRequest } from 'node:http';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createGuard, isOwn } from '../server/guard.js';
import { dynamo, isPrivate } from '../server/index.js';
import { createRewriting } from '../server/rewriting.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

/** a dynamo server and the site behind it, both gone when the test is */
async function proxied(t, handler, opts = {}) {
	const upstream = createServer(handler);
	const up = await listen(upstream);
	const dy = dynamo({ impersonate: false, turn: false, allowPrivate: true, ...opts });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	proxy.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(proxy);
	t.after(() => {
		dy.close();
		for (const s of [proxy, upstream]) {
			s.closeAllConnections();
			s.close();
		}
	});
	const relay = (path) => `/dynamo/r?u=${encodeURIComponent(`http://127.0.0.1:${up}${path}`)}`;
	return { up, port, upstream, relay, direct: (path) => `/dynamo/~/http:127.0.0.1:${up}${path}` };
}

const get = (port, path, headers = {}) =>
	new Promise((resolve, reject) => {
		httpGet({ host: '127.0.0.1', port, path, headers }, (res) => {
			let text = '';
			res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
		}).on('error', reject);
	});

const upgrade = (port, path, headers = {}) =>
	new Promise((resolve) => {
		const req = httpRequest({ host: '127.0.0.1', port, path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
		req.on('upgrade', (res, socket) => resolve({ status: 101, socket }));
		req.on('response', (res) => resolve({ status: res.statusCode }));
		req.on('error', () => resolve({ status: 0 }));
		req.end();
	});

test('the machine’s own addresses, and a cloud’s host agent, are not public', () => {
	for (const list of Object.values(networkInterfaces())) for (const i of list) assert.equal(isOwn(i.address), true, i.address);
	assert.equal(isOwn('8.8.8.8'), false);
	assert.equal(isPrivate('168.63.129.16'), true);
	assert.equal(isPrivate('168.63.129.17'), false);
});

test('a filter that throws, or answers later, refuses; a trailing dot does not get past one', (t) => {
	t.mock.method(console, 'error', () => {});
	const refusal = (filter, url) => createGuard({ filter }).refusal(new URL(url));
	assert.equal(refusal(() => true, 'https://a.test/'), null);
	assert.equal(refusal(() => undefined, 'https://a.test/'), null);
	assert.equal(refusal(() => false, 'https://a.test/'), 'refused');
	assert.equal(refusal(async () => true, 'https://a.test/'), 'refused');
	assert.equal(refusal(async () => { throw new Error('x'); }, 'https://a.test/'), 'refused');
	assert.equal(refusal(() => { throw new Error('x'); }, 'https://a.test/'), 'refused');
	assert.equal(refusal((u) => !u.hostname.endsWith('.internal'), 'https://db.internal./x'), 'refused');
	assert.equal(refusal(null, 'http://mail.test:25/'), 'refusing port');
	assert.equal(refusal(null, 'https://a.test:8443/'), null);
});

test('a WebSocket is for pages of the server’s own origin', async (t) => {
	const p = await proxied(t, (req, res) => res.end(), { origins: ['https://app.test'] });
	const open = async (name, headers) => {
		const r = await upgrade(p.port, `/dynamo/${name}`, headers);
		r.socket?.destroy();
		return r.status;
	};
	const own = `http://127.0.0.1:${p.port}`;
	for (const name of ['m', 'c', 'c/']) {
		for (const origin of ['https://evil.test', 'null', `http://127.0.0.1:1`, `http://127.0.0.1.evil.test:${p.port}`]) assert.equal(await open(name, { origin }), 403, `${name} ${origin}`);
		for (const headers of [{}, { origin: own }, { origin: 'https://app.test' }, { origin: 'https://p.test', 'sec-fetch-site': 'same-origin' }, { origin: 'https://p.test:8443', host: 'p.test' }, { origin: 'https://p.test', 'x-forwarded-host': 'p.test' }]) assert.equal(await open(name, headers), 101, `${name} ${JSON.stringify(headers)}`);
	}
	assert.equal(await open(`w?u=${encodeURIComponent(`ws://127.0.0.1:${p.up}/`)}`, { origin: 'https://evil.test' }), 403);
});

test('a site’s script is not served as a service worker', async (t) => {
	const p = await proxied(t, (req, res) => res.writeHead(200, { 'content-type': 'text/javascript' }).end('1'));
	assert.equal((await get(p.port, p.direct('/sw.js'), { 'service-worker': 'script' })).status, 403);
	assert.equal((await get(p.port, p.direct('/sw.js'), { 'sec-fetch-dest': 'serviceworker' })).status, 403);
	assert.equal((await get(p.port, p.direct('/sw.js'))).status, 200);
});

test('what is rewritten here is bounded, compressed or not', async (t) => {
	const bomb = gzipSync(Buffer.alloc(40 << 20, 32));
	const p = await proxied(t, (req, res) => {
		if (req.url === '/bomb') return res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip' }).end(bomb);
		if (req.url === '/odd') return res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'constructor' }).end('1');
		if (req.url === '/gzipped') return res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync('<a href="https://other.test/">x</a>'));
		res.writeHead(200, { 'content-type': 'text/javascript' });
		const more = () => {
			while (res.write(Buffer.alloc(1 << 20, 32)));
		};
		res.on('drain', more);
		more();
	});
	for (const path of ['/bomb', '/odd', '/endless']) assert.equal((await get(p.port, p.direct(path), { 'sec-fetch-dest': 'script' })).status, 502, path);
	const doc = await get(p.port, p.direct('/gzipped'), { 'sec-fetch-dest': 'object', 'sec-fetch-mode': 'navigate' });
	assert.match(doc.text, /href="\/dynamo\/~\/https:other\.test\/"/);
	assert.equal(doc.headers['content-encoding'], undefined);
});

test('a script that takes for ever to rewrite is given up on, and the next one is not', async (t) => {
	const r = createRewriting({ threads: 1, deadline: 500 });
	t.after(() => r.close());
	const job = (text) => ({ kind: 'script', body: Buffer.from(text), type: 'text/javascript', url: 'https://a.test/', prefix: '/dynamo/~/', codec: 'plain' });
	const slow = assert.rejects(r.rewrite(job('.top]'.repeat(200000))), /too long/);
	const next = r.rewrite(job('window.top'));
	// (and the server goes on meanwhile)
	const t0 = Date.now();
	await new Promise((done) => setTimeout(done, 20));
	assert.ok(Date.now() - t0 < 300);
	await slow;
	assert.equal((await next).toString(), 'window.$dy$top');
	assert.equal((await r.rewrite(job('window.top'))).toString(), 'window.$dy$top');
});

test('a request body has a limit', async (t) => {
	let hits = 0;
	const p = await proxied(
		t,
		(req, res) => {
			hits++;
			req.resume().on('end', () => res.end('ok'));
		},
		{ maxBody: 1000 },
	);
	const post = (headers, body) =>
		new Promise((resolve) => {
			const req = httpRequest({ host: '127.0.0.1', port: p.port, path: p.relay('/'), method: 'POST', headers: { 'x-dy': '%5B%5D', ...headers } }, (res) => resolve(res.resume().statusCode));
			req.on('error', () => resolve('cut off'));
			req.end(body);
		});
	assert.equal(await post({ 'content-length': 1000 }, 'x'.repeat(1000)), 200);
	assert.equal(await post({ 'content-length': 1001 }, 'x'.repeat(1001)), 413);
	assert.equal(await post({ 'transfer-encoding': 'chunked' }, 'x'.repeat(1001)), 'cut off');
	assert.equal(hits, 1);
});

/** a mux client speaking raw messages: [type, id, payload] */
async function mux(port) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/dynamo/m`);
	ws.binaryType = 'arraybuffer';
	const got = [];
	const closed = new Promise((r) => (ws.onclose = (e) => r(e.code)));
	ws.onmessage = (e) => got.push([new Uint8Array(e.data)[0], new DataView(e.data).getUint32(1), Buffer.from(e.data, 5).toString()]);
	await new Promise((r) => (ws.onopen = r));
	const send = (type, id, payload = '') => {
		const head = Buffer.alloc(5);
		head[0] = type;
		head.writeUInt32BE(id, 1);
		ws.send(Buffer.concat([head, Buffer.from(payload)]));
	};
	return { ws, got, closed, send };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('one mux request is one request, and its body has a limit too', async (t) => {
	const seen = [];
	const p = await proxied(t, (req, res) => {
		let body = '';
		req.on('data', (d) => (body += d)).on('end', () => (seen.push(body), res.end('ok')));
	}, { maxBody: 1000 });
	const m = await mux(p.port);
	const meta = JSON.stringify({ u: `http://127.0.0.1:${p.up}/`, m: 'POST' });
	m.send(1, 1, meta);
	m.send(2, 1, 'body');
	for (let i = 0; i < 20; i++) m.send(3, 1);
	m.send(1, 2, meta);
	m.send(2, 2, 'x'.repeat(2000));
	m.send(3, 2);
	await sleep(200);
	assert.deepEqual(seen, ['body']);
	assert.deepEqual(m.got.filter(([, id]) => id === 2), [[7, 2, '{"e":"request body too large"}']]);
	// what was held is given back
	m.send(1, 3, meta);
	m.send(2, 3, 'y'.repeat(900));
	m.send(3, 3);
	await sleep(200);
	assert.equal(seen.length, 2);
	m.ws.close();
});

test('a WebSocket message has a limit, and a client’s frames are masked', async (t) => {
	const p = await proxied(t, (req, res) => res.end());
	const m = await mux(p.port);
	m.ws.send(new Uint8Array((16 << 20) + 1));
	assert.equal(await m.closed, 1009);
	// a frame that says it is longer than any memory, and one unmasked
	for (const [bytes, code] of [[[0x82, 0xff, 0x7f, 255, 255, 255, 255, 255, 255, 255, 1, 2, 3, 4], 1009], [[0x82, 1, 0], 1002], [[0x89, 0xfe, 1, 0], 1002]]) {
		const { socket } = await upgrade(p.port, '/dynamo/m');
		const answer = new Promise((r) => socket.once('data', r));
		socket.write(Buffer.from(bytes));
		assert.deepEqual([...(await answer)], [0x88, 2, code >> 8, code & 0xff]);
		socket.destroy();
	}
});

test('a WebSocket the page leaves before the site answers leaves nothing open', async (t) => {
	const p = await proxied(t, (req, res) => res.end());
	let gone;
	const left = new Promise((r) => (gone = r));
	const asked = new Promise((r) => p.upstream.on('upgrade', (req, socket) => (socket.on('end', gone).on('error', () => {}).resume(), r())));
	const req = httpRequest({ host: '127.0.0.1', port: p.port, path: `/dynamo/w?u=${encodeURIComponent(`ws://127.0.0.1:${p.up}/`)}`, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
	req.on('error', () => {});
	req.end();
	await asked;
	req.destroy();
	assert.equal(await Promise.race([left.then(() => 'closed'), sleep(2000)]), 'closed');
});
