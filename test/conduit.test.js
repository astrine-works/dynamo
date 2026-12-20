import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { createServer, request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { dynamo } from '../server/index.js';
import { buildPacket, buildInfo, parsePacket } from '../server/wisp.js';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// A tiny WebSocket frame reader/writer for raw sockets.
// Server frames are unmasked; client frames must be masked.

function createFrameReader(socket, initialHead) {
	let buf = initialHead?.length ? Buffer.from(initialHead) : Buffer.alloc(0);
	const waiters = [];

	function tryParse() {
		while (waiters.length && buf.length >= 2) {
			let len = buf[1] & 0x7f;
			let off = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				len = Number(buf.readBigUInt64BE(2));
				off = 10;
			}
			if (buf.length < off + len) return;
			const payload = Buffer.from(buf.subarray(off, off + len));
			buf = buf.subarray(off + len);
			waiters.shift()(payload);
		}
	}

	socket.on('data', (chunk) => {
		buf = Buffer.concat([buf, chunk]);
		tryParse();
	});

	return {
		read() {
			return new Promise((resolve) => {
				waiters.push(resolve);
				tryParse();
			});
		},
	};
}

function maskedFrame(data) {
	const len = data.length;
	const mask = randomBytes(4);
	let header;
	if (len < 126) {
		header = Buffer.alloc(6);
		header[0] = 0x82;
		header[1] = 0x80 | len;
		mask.copy(header, 2);
	} else if (len < 65536) {
		header = Buffer.alloc(8);
		header[0] = 0x82;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
		mask.copy(header, 4);
	} else {
		header = Buffer.alloc(14);
		header[0] = 0x82;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(len), 2);
		mask.copy(header, 10);
	}
	const masked = Buffer.alloc(data.length);
	for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
	return Buffer.concat([header, masked]);
}

function wsUpgrade(port, path) {
	const key = randomBytes(16).toString('base64');
	return new Promise((resolve, reject) => {
		const req = httpRequest({
			host: '127.0.0.1',
			port,
			path,
			headers: {
				Upgrade: 'websocket',
				Connection: 'Upgrade',
				'Sec-WebSocket-Version': '13',
				'Sec-WebSocket-Key': key,
			},
		});
		req.on('upgrade', (res, socket, head) => resolve({ res, socket, head }));
		req.on('error', reject);
		req.end();
	});
}

test('end-to-end: Wisp v2 through dynamo server relays TCP', async () => {
	// echo server
	const echo = createNetServer((sock) => sock.pipe(sock));
	const echoPort = await listen(echo);

	// dynamo server
	const dy = dynamo({ allowPrivate: true });
	const server = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	server.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(server);

	const { socket, head } = await wsUpgrade(port, `${dy.base}c`);
	const reader = createFrameReader(socket, head);

	// Read server INFO
	const info = parsePacket(await reader.read());
	assert.equal(info.type, 0x05, 'first packet is INFO');

	// Send client INFO
	socket.write(maskedFrame(buildInfo()));

	// Read CONTINUE on stream 0
	const cont = parsePacket(await reader.read());
	assert.equal(cont.type, 0x03, 'second packet is CONTINUE');
	assert.equal(cont.streamId, 0);

	// CONNECT to echo server
	const connectPayload = Buffer.alloc(3 + 9);
	connectPayload[0] = 0x01; // TCP
	connectPayload.writeUInt16LE(echoPort, 1);
	connectPayload.write('127.0.0.1', 3);
	socket.write(maskedFrame(buildPacket(0x01, 1, connectPayload)));

	// Read CONTINUE for stream 1
	const cont2 = parsePacket(await reader.read());
	assert.equal(cont2.type, 0x03, 'CONTINUE for stream 1');
	assert.equal(cont2.streamId, 1);

	// Send DATA
	socket.write(maskedFrame(buildPacket(0x02, 1, Buffer.from('hello conduit'))));

	// Read echoed DATA
	const data = parsePacket(await reader.read());
	assert.equal(data.type, 0x02, 'echoed DATA');
	assert.equal(data.streamId, 1);
	assert.deepEqual(data.payload, Buffer.from('hello conduit'));

	// send a WebSocket close frame before destroying, so the wisp server
	// cleans up its TCP connections to the echo server
	const closeFrame = Buffer.alloc(6);
	closeFrame[0] = 0x88; // FIN + close
	closeFrame[1] = 0x80; // masked, 0 payload
	const closeMask = randomBytes(4);
	closeMask.copy(closeFrame, 2);
	socket.write(closeFrame);
	await new Promise((r) => setTimeout(r, 50));
	socket.destroy();
	dy.close();
	await new Promise((r) => server.close(r));
	await new Promise((r) => echo.close(r));
});

test('conduit SW transport: createConduitTransport wraps port messages', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');

	// mock MessagePort
	const port = {
		onmessage: null,
		posted: [],
		postMessage(msg, transfer) {
			this.posted.push({ msg, transfer });
		},
	};

	const t = createConduitTransport(port);

	// fire a request
	const p = t.request('https://example.com', {
		method: 'GET',
		keyed: [['accept', '*/*']],
		loose: [],
		body: undefined,
		cache: 'default',
	});

	assert.equal(port.posted.length, 1);
	const sent = port.posted[0].msg;
	assert.equal(sent.type, 'fetch');
	assert.equal(sent.url, 'https://example.com');
	assert.equal(sent.method, 'GET');

	// simulate the SharedWorker: the head, then the body in pieces
	const chunk = (s) => new TextEncoder().encode(s).buffer;
	port.onmessage({ data: { type: 'fetch-res', id: sent.id, status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] } });

	const res = await p;
	assert.equal(res.status, 200);
	assert.equal(res.statusText, 'OK');
	assert.deepEqual(res.headers, [['content-type', 'text/plain']]);
	assert.ok(res.body instanceof ReadableStream, 'body is a ReadableStream');

	// a piece is readable while the response is still open
	const reader = res.body.getReader();
	port.onmessage({ data: { type: 'fetch-chunk', id: sent.id, chunk: chunk('hel') } });
	const first = await reader.read();
	assert.equal(new TextDecoder().decode(first.value), 'hel');
	assert.equal(first.done, false);

	port.onmessage({ data: { type: 'fetch-chunk', id: sent.id, chunk: chunk('lo') } });
	port.onmessage({ data: { type: 'fetch-end', id: sent.id } });
	assert.equal(new TextDecoder().decode((await reader.read()).value), 'lo');
	assert.ok((await reader.read()).done, 'stream closes at fetch-end');

	t.close();
});

test('conduit SW transport: arrayBuffer() collects the streamed body', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(port);
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	const id = port.posted[0].id;
	const enc = (s) => new TextEncoder().encode(s).buffer;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: enc('ab') } });
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: enc('cd') } });
	port.onmessage({ data: { type: 'fetch-end', id } });
	assert.equal(new TextDecoder().decode(await res.arrayBuffer()), 'abcd');
	t.close();
});

test('conduit SW transport: a failure mid-body errors the stream', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(port);
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	const reader = res.body.getReader();
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: new TextEncoder().encode('x').buffer } });
	assert.equal(new TextDecoder().decode((await reader.read()).value), 'x');
	// what was already read stays read; the rest of the body is an error
	port.onmessage({ data: { type: 'fetch-error', id, error: 'connection reset' } });
	await assert.rejects(reader.read(), { message: 'connection reset' });
	t.close();
});

test('conduit SW transport: cancelling the body tells the worker to stop', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(port);
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	await res.body.cancel();
	assert.deepEqual(port.posted.at(-1), { type: 'fetch-cancel', id });
	// what the worker had in flight is dropped, not delivered to a closed stream
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: new ArrayBuffer(1) } });
	t.close();
});

test('conduit SW transport: abort after the head errors the body and cancels', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(port);
	const ac = new AbortController();
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default', signal: ac.signal });
	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	const reader = res.body.getReader();
	ac.abort();
	await assert.rejects(reader.read(), { name: 'AbortError' });
	assert.deepEqual(port.posted.at(-1), { type: 'fetch-cancel', id });
	t.close();
});

test('conduit SW transport: error response rejects', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = {
		onmessage: null,
		posted: [],
		postMessage(msg) { this.posted.push(msg); },
	};
	const t = createConduitTransport(port);

	const p = t.request('https://fail.test', {
		method: 'GET',
		keyed: [],
		loose: [],
		body: undefined,
		cache: 'default',
	});

	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, error: 'network failure' } });

	await assert.rejects(p, { message: 'network failure' });
	t.close();
});

test('conduit SW transport: pre-aborted signal rejects immediately', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, postMessage() {} };
	const t = createConduitTransport(port);
	const ac = new AbortController();
	ac.abort();
	const p = t.request('https://example.com', {
		method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default',
		signal: ac.signal,
	});
	await assert.rejects(p, { name: 'AbortError' });
	t.close();
});

test('conduit SW transport: abort signal rejects', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, postMessage() {} };
	const t = createConduitTransport(port);

	const ac = new AbortController();
	const p = t.request('https://example.com', {
		method: 'GET',
		keyed: [],
		loose: [],
		body: undefined,
		cache: 'default',
		signal: ac.signal,
	});

	ac.abort();
	await assert.rejects(p, { name: 'AbortError' });
	t.close();
});
