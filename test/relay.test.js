import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { dynamo } from '../server/index.js';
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

test('private addresses are refused by default', async () => {
	const dy = dynamo();
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	const r = await fetch(`http://127.0.0.1:${port}/dynamo/r?u=${encodeURIComponent('http://127.0.0.1:1/')}`);
	assert.equal(r.status, 403);
	dy.close();
	proxy.close();
});
