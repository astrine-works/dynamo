// Static files under watch: an unchanged file keeps its compressed
// forms between requests, and a changed one is picked up at once.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dynamo } from '../server/index.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

// incompressible bytes, so the compressing pass has real work to repeat
function noise(bytes) {
	let seed = 123456789;
	const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
	const body = Buffer.alloc(bytes);
	for (let i = 0; i < bytes; i++) body[i] = Math.floor(next() * 256);
	return body;
}

test('watch mode caches compressed forms until the file changes', async () => {
	const dist = mkdtempSync(join(tmpdir(), 'dynamo-files-'));
	const path = join(dist, 'payload.js');
	const body = noise(256 * 1024);
	writeFileSync(path, body);
	const dy = dynamo({ watch: true, dist });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	const get = async () => {
		const res = await fetch(`http://127.0.0.1:${port}/dynamo/payload.js`, { headers: { 'accept-encoding': 'br' } });
		return { status: res.status, encoding: res.headers.get('content-encoding'), etag: res.headers.get('etag'), bytes: Buffer.from(await res.arrayBuffer()) };
	};
	try {
		const first = await get();
		assert.equal(first.status, 200);
		assert.equal(first.encoding, 'br');
		assert.deepEqual(first.bytes, body);

		// An unchanged file is answered from its cached forms: stat alone
		// decides, so the file need not even be readable. A recompressing
		// pass would fail to open it. (Root and Windows ignore mode bits.)
		if (process.platform !== 'win32' && process.getuid?.() !== 0) {
			chmodSync(path, 0o000);
			try {
				const second = await get();
				assert.equal(second.status, 200);
				assert.deepEqual(second.bytes, body);
				assert.equal(second.etag, first.etag);
			} finally {
				chmodSync(path, 0o644);
			}
		}

		writeFileSync(path, Buffer.concat([body, Buffer.from('x')]));
		const third = await get();
		assert.equal(third.bytes.length, body.length + 1);
		assert.notEqual(third.etag, first.etag);
	} finally {
		proxy.close();
		rmSync(dist, { recursive: true, force: true });
	}
});
