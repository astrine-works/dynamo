import assert from 'node:assert/strict';
import { createServer, get as httpGet } from 'node:http';
import { test } from 'node:test';
import { dynamo } from '../server/index.js';
import { labelSite, originSite, siteLabel, siteOrigin } from '../src/shared/isolation.js';

test('a site’s label spells it, and no two sites share one', () => {
	const sites = ['bank.com', 'a-b.com', 'a.b-com', 'xn--p1ai.xn--p1ai', 'my_site.github.io', '127.0.0.1', '[::1]', 'localhost'];
	const labels = sites.map(siteLabel);
	assert.equal(new Set(labels).size, sites.length);
	labels.forEach((l, i) => {
		assert.match(l, /^s-[a-z0-9-]*[a-z0-9]$/);
		assert.equal(labelSite(l), sites[i]);
		assert.equal(new URL(`http://${l}.proxy.test`).hostname, `${l}.proxy.test`);
	});
	assert.equal(siteLabel(`${'a'.repeat(60)}.com`), null);
	assert.equal(siteOrigin('https://proxy.test:8443', 'bank.com'), 'https://s-bank-dcom.proxy.test:8443');
	assert.equal(originSite('https://proxy.test:8443', 'https://s-bank-dcom.proxy.test:8443/x'), 'bank.com');
	for (const other of ['https://s-bank-dcom.proxy.test', 'http://s-bank-dcom.proxy.test:8443', 'https://s-bank-dcom.evilproxy.test:8443', 'https://x.s-bank-dcom.proxy.test:8443', 'null'])
		assert.equal(originSite('https://proxy.test:8443', other), null, other);
});

test('with isolation, nothing proxied is answered on the proxy’s own host', async (t) => {
	let asked = 0;
	const upstream = createServer((req, res) => res.end(`${++asked}`));
	await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
	const dy = dynamo({ allowPrivate: true, isolation: 'proxy.test' });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
	t.after(() => {
		dy.close();
		proxy.closeAllConnections();
		proxy.close();
		upstream.close();
	});
	const path = `/dynamo/~/http:127.0.0.1:${upstream.address().port}/page?q`;
	const get = (host, headers = {}) =>
		new Promise((resolve) =>
			httpGet({ port: proxy.address().port, path, headers: { host, ...headers } }, (res) => {
				let body = '';
				res.on('data', (c) => (body += c)).on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body }));
			}),
		);
	const navigate = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };

	const sent = await get('proxy.test', navigate);
	assert.deepEqual([sent.status, sent.location], [307, `//s-127-d0-d0-d1.proxy.test${path}`]);
	// (a host that is no site's counts as the proxy's own)
	for (const host of ['proxy.test', 'other.test', 'www.proxy.test'])
		assert.equal((await get(host, { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' })).status, 404, host);
	assert.equal((await get('proxy.test', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'object' })).status, 404);
	assert.equal(asked, 0);

	const loading = await get('s-127-d0-d0-d1.proxy.test', navigate);
	assert.match(loading.body, /src="\/dynamo\/bridge\.html"/);
	assert.equal(asked, 0);
	// a sandboxed frame there has no worker: its files are still relayed
	const image = { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image', 'sec-fetch-site': 'cross-site' };
	assert.equal((await get('s-127-d0-d0-d1.proxy.test', { ...image, referer: 'https://proxy.test/' })).status, 200);
	assert.equal((await get('s-127-d0-d0-d1.proxy.test', { ...image, referer: 'https://evil.test/' })).status, 403);
});
