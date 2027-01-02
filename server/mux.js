// The multiplexed relay: many requests over one WebSocket, for deployments
// that reach the browser over HTTP/1.1 (where it allows six connections per
// host, which a proxied page fills at once). Over HTTP/2 or HTTP/3 the
// service worker uses plain fetch() to the relay instead.
//
// Frames, both ways: [type u8][stream id u32][payload]
//   client -> server: 1 REQ (JSON { u, m, h: [[k, v]], ae }), 2 BODY (bytes),
//                     3 REQ_END, 8 CANCEL
//   server -> client: 4 HEAD (JSON { s, t, h }), 5 DATA (bytes), 6 END,
//                     7 ERR (JSON { e })
// Sealed (`session`, server/seal.js), every payload there is gets encrypted,
// with the frame's first five bytes as AAD. (END, REQ_END and CANCEL have none:
// sealing is against reading, not against what can forge frames.)
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// the largest message taken: the clients cut what they send at 1 MB
const MAX_MESSAGE = 16 << 20;
// a client that does not read is not read from either, beyond this
const MAX_UNSENT = 8 << 20;
const MAX_STREAMS = 2048;

/**
 * accept a WebSocket upgrade; returns { send(buf), onmessage, onclose, close() }
 * A browser (or epoxy in one) fails a socket whose server answers none of the
 * subprotocols it offered, so one of them is selected: the first of `prefer`
 * that was offered, else the first offered.
 */
export function acceptWebSocket(req, socket, prefer = []) {
	const key = req.headers['sec-websocket-key'];
	if (!key) {
		socket.destroy();
		return null;
	}
	const accept = createHash('sha1').update(key + GUID).digest('base64');
	const offered = String(req.headers['sec-websocket-protocol'] ?? '')
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean);
	const chosen = prefer.find((p) => offered.includes(p)) ?? offered[0];
	socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${chosen ? `Sec-WebSocket-Protocol: ${chosen}\r\n` : ''}\r\n`);
	socket.setNoDelay(true);
	const ws = { onmessage: null, onclose: null, closed: false };
	// what has arrived of the next frame, and how much of it there has to be
	let chunks = [];
	let size = 0;
	let need = 2;
	// a fragmented message so far
	let parts = [];
	let partsSize = 0;
	socket.on('data', (chunk) => {
		if (ws.closed) return;
		chunks.push(chunk);
		size += chunk.length;
		if (size < need) return;
		let buf = chunks.length === 1 ? chunk : Buffer.concat(chunks, size);
		while (!ws.closed) {
			need = 2;
			if (buf.length < need) break;
			const b0 = buf[0];
			const b1 = buf[1];
			const op = b0 & 0x0f;
			let len = b1 & 0x7f;
			let off = 2;
			if (len > 125) {
				off = need = len === 126 ? 4 : 10;
				if (buf.length < need) break;
				len = len === 126 ? buf.readUInt16BE(2) : Number(buf.readBigUInt64BE(2));
			}
			// (a client masks its frames, and a control frame is small)
			if (!(b1 & 0x80) || (op > 7 && len > 125)) return ws.close(1002);
			if (partsSize + len > MAX_MESSAGE) return ws.close(1009);
			need = off + 4 + len;
			if (buf.length < need) break;
			const m = buf.subarray(off, off + 4);
			const payload = Buffer.from(buf.subarray(off + 4, need));
			for (let i = 0; i < len; i++) payload[i] ^= m[i & 3];
			buf = buf.subarray(need);
			if (op === 8) return ws.close();
			if (op === 9) {
				frame(10, payload);
				continue;
			}
			if (op === 10) continue;
			if (len) parts.push(payload);
			partsSize += len;
			if (b0 & 0x80) {
				const msg = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsSize);
				parts = [];
				partsSize = 0;
				ws.onmessage?.(msg);
			}
		}
		chunks = buf.length ? [buf] : [];
		size = buf.length;
		if (socket.writableLength > MAX_UNSENT && !socket.isPaused()) {
			socket.pause();
			socket.once('drain', () => socket.resume());
		}
	});
	const frame = (op, payload) => {
		if (ws.closed) return false;
		const len = payload.length;
		let head;
		if (len < 126) head = Buffer.from([0x80 | op, len]);
		else if (len < 65536) {
			head = Buffer.alloc(4);
			head[0] = 0x80 | op;
			head[1] = 126;
			head.writeUInt16BE(len, 2);
		} else {
			head = Buffer.alloc(10);
			head[0] = 0x80 | op;
			head[1] = 127;
			head.writeBigUInt64BE(BigInt(len), 2);
		}
		socket.write(head);
		return socket.write(payload);
	};
	ws.send = (payload) => frame(2, payload);
	ws.socket = socket;
	ws.close = (code) => {
		if (ws.closed) return;
		ws.closed = true;
		chunks = parts = [];
		// (what else the client sends is read and dropped, or its end would not be seen)
		socket.resume();
		try {
			socket.end(code === undefined ? Buffer.from([0x88, 0]) : Buffer.from([0x88, 2, code >> 8, code & 0xff]));
		} catch {}
		// (a client that keeps the connection open all the same)
		setTimeout(() => socket.destroy(), 5000).unref();
		ws.onclose?.();
	};
	socket.on('close', () => {
		if (!ws.closed) {
			ws.closed = true;
			ws.onclose?.();
		}
	});
	socket.on('error', () => socket.destroy());
	return ws;
}

/**
 * serve the mux protocol on an accepted socket
 * @param {ReturnType<typeof acceptWebSocket>} ws
 * @param {(meta: object, body: Buffer | null, out: object) => void} start
 *   starts an upstream request; out has head(obj), data(buf), end(), error(msg)
 *   and onabort
 * @param {{ maxBody?: number, session?: object }} [o]  `maxBody`: bytes of request bodies held at once, all streams together
 */
export function serveMux(ws, start, { maxBody = Infinity, session = null } = {}) {
	const streams = new Map();
	let held = 0;
	const send = (type, id, payload) => {
		let p = typeof payload === 'string' ? Buffer.from(payload) : (payload ?? Buffer.alloc(0));
		const head = Buffer.allocUnsafe(5);
		head[0] = type;
		head.writeUInt32BE(id, 1);
		if (session && p.length) p = session.seal(p, head);
		return ws.send(Buffer.concat([head, p], 5 + p.length));
	};
	const drop = (id) => {
		const s = streams.get(id);
		if (!s) return undefined;
		streams.delete(id);
		held -= s.size;
		return s;
	};
	const refuse = (id, e) => {
		drop(id);
		send(7, id, JSON.stringify({ e }));
	};
	ws.onmessage = (msg) => {
		if (msg.length < 5) return;
		const type = msg[0];
		const id = msg.readUInt32BE(1);
		let payload = msg.subarray(5);
		if (session && payload.length) {
			try {
				payload = session.open(payload, msg.subarray(0, 5));
			} catch {
				// (a key from before a restart: 4001 has the client ask again)
				return ws.close(4001);
			}
		}
		if (type === 1) {
			// (an id in use is its first request's)
			if (streams.has(id)) return;
			if (streams.size >= MAX_STREAMS) return refuse(id, 'too many requests');
			let meta;
			try {
				meta = JSON.parse(payload.toString('utf8'));
			} catch {
				return refuse(id, 'bad request');
			}
			streams.set(id, { meta, chunks: [], size: 0, out: null });
		} else if (type === 2) {
			const s = streams.get(id);
			if (!s || s.out) return;
			// (kept as it is: each message has memory of its own)
			s.chunks.push(payload);
			s.size += msg.length;
			held += msg.length;
			if (held > maxBody) refuse(id, 'request body too large');
		} else if (type === 3) {
			const s = streams.get(id);
			if (!s || s.out) return;
			const out = {
				head: (o) => send(4, id, JSON.stringify(o)),
				data: (b) => send(5, id, b),
				end: () => {
					drop(id);
					send(6, id);
				},
				error: (e) => refuse(id, String(e)),
				onabort: null,
				// backpressure: the socket's
				drain: (fn) => ws.socket.once('drain', fn),
			};
			s.out = out;
			const { meta, chunks } = s;
			s.meta = s.chunks = null;
			start(meta, chunks.length ? Buffer.concat(chunks) : null, out);
		} else if (type === 8) drop(id)?.out?.onabort?.();
	};
	ws.onclose = () => {
		for (const s of streams.values()) s.out?.onabort?.();
		streams.clear();
		held = 0;
	};
}
