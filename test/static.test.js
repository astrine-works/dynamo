import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { dynamo } from '../server/index.js';

const source = Array.from({ length: 4000 }, (_, i) => `export const v${i} = ${i * 7};\n`).join('');

function built(t, opts) {
	const dist = mkdtempSync(join(tmpdir(), 'dy-dist-'));
	writeFileSync(join(dist, 'app.js'), source);
	const dy = dynamo({ impersonate: false, dist, ...opts });
	t.after(() => {
		dy.close();
		rmSync(dist, { recursive: true });
	});
	return dy;
}

/** one request to the file handler, without a socket: `done` is its response */
function ask(dy, headers = {}) {
	const res = { headers: {}, statusCode: 200, writableEnded: false };
	res.done = new Promise((resolve) => {
		res.setHeader = (k, v) => (res.headers[k] = v);
		res.end = (body) => {
			res.writableEnded = true;
			res.body = body;
			resolve(res);
		};
	});
	assert.equal(dy.handle({ url: '/dynamo/app.js', method: 'GET', headers }, res), true);
	return res;
}

test('a file is compressed off the request path, and served compressed all the same', async (t) => {
	const dy = built(t);
	const first = ask(dy, { 'accept-encoding': 'gzip, br' });
	assert.equal(first.writableEnded, false, 'still compressing: the event loop is free');
	const br = await first.done;
	assert.equal(br.headers['content-encoding'], 'br');
	assert.equal(br.headers['content-length'], br.body.length);
	assert.equal(brotliDecompressSync(br.body).toString(), source);
	const gz = await ask(dy, { 'accept-encoding': 'gzip' }).done;
	assert.equal(gz.headers['content-encoding'], 'gzip');
	assert.equal(gunzipSync(gz.body).toString(), source);
});

test('a revalidation does not wait for compression', async (t) => {
	const dy = built(t);
	const full = await ask(dy).done;
	const again = built(t);
	const res = ask(again, { 'if-none-match': full.headers.etag });
	assert.equal(res.writableEnded, true);
	assert.equal(res.statusCode, 304);
});

test('watch mode answers at once, compressed', (t) => {
	const res = ask(built(t, { watch: true }), { 'accept-encoding': 'br' });
	assert.equal(res.writableEnded, true);
	assert.equal(res.headers['content-encoding'], 'br');
});
