// A WebSocket (RFC 6455) over one of Epoxy's byte streams. Epoxy's own
// `connect_websocket` puts the whole URL on the request line, leaves the port
// out of Host and sends User-Agent twice; Spotify's dealer never answers that,
// and the web player waits for it before it draws anything.

const [CONTINUATION, TEXT, BINARY, CLOSE, PING, PONG] = [0, 1, 2, 8, 9, 10];
const MAX_MESSAGE = 1 << 28;
// how long a server has to answer our close before the stream is dropped
const CLOSE_TIMEOUT = 5000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const concat = (parts, size) => {
	const out = new Uint8Array(size);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};
/** where the blank line ending the response head starts, or -1 */
const headEnd = (b) => {
	for (let i = b.indexOf(13); i !== -1; i = b.indexOf(13, i + 1)) if (b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
	return -1;
};

/**
 * @param {{ read: ReadableStream<Uint8Array>, write: WritableStream<Uint8Array> }} stream  connected to the server
 * @param {URL} url
 * @param {string[]} protocols
 * @param {Record<string, string>} headers
 * @param {{ open(protocol: string): void, message(data: string | Uint8Array): void, close(code: number, reason: string): void, error(why: string): void }} on
 * @returns {Promise<{ send(data: string | ArrayBuffer): void, close(code?: number, reason?: string): void }>} rejects when the handshake fails
 */
export async function webSocket(stream, url, protocols, headers, on) {
	const reader = stream.read.getReader();
	const writer = stream.write.getWriter();
	// (a write to a dead stream fails: the read side reports it)
	const write = (bytes) => void writer.write(bytes).catch(() => {});
	const drop = () => {
		reader.cancel().catch(() => {});
		writer.close().catch(() => {});
	};
	// read, and not yet consumed
	let rest = new Uint8Array(0);
	let protocol = '';

	try {
		const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
		let request = `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n`;
		if (protocols.length) request += `Sec-WebSocket-Protocol: ${protocols.join(', ')}\r\n`;
		for (const [k, v] of Object.entries(headers)) {
			if (/[\r\n]/.test(k + v)) throw new Error('invalid websocket header');
			request += `${k}: ${v}\r\n`;
		}
		write(encoder.encode(`${request}\r\n`));

		let end = -1;
		while (end === -1) {
			const { value, done } = await reader.read();
			if (done) throw new Error('connection closed during the websocket handshake');
			rest = concat([rest, value], rest.length + value.length);
			end = headEnd(rest);
			if (end === -1 && rest.length > 1 << 18) throw new Error('websocket response head too large');
		}
		const [status, ...lines] = new TextDecoder().decode(rest.subarray(0, end)).split('\r\n');
		rest = rest.subarray(end + 4);
		const code = Number(status.split(' ')[1]);
		if (code !== 101) throw new Error(`Invalid websocket response status code: ${code} != 101`);
		let upgrade = '';
		for (const line of lines) {
			const colon = line.indexOf(':');
			const name = line.slice(0, colon).toLowerCase();
			if (name === 'upgrade') upgrade = line.slice(colon + 1).trim().toLowerCase();
			else if (name === 'sec-websocket-protocol') protocol = line.slice(colon + 1).trim();
		}
		if (upgrade !== 'websocket') throw new Error(`Invalid websocket upgrade header: "${upgrade}"`);
	} catch (e) {
		drop();
		throw e;
	}

	/** exactly the next n bytes */
	async function take(n) {
		if (rest.length >= n) {
			const out = rest.subarray(0, n);
			rest = rest.subarray(n);
			return out;
		}
		const out = new Uint8Array(n);
		out.set(rest);
		for (let at = rest.length; at < n; ) {
			const { value, done } = await reader.read();
			if (done) throw new Error('connection closed');
			const k = Math.min(value.length, n - at);
			out.set(value.subarray(0, k), at);
			at += k;
			rest = value.subarray(k);
		}
		return out;
	}

	function frame(opcode, payload) {
		const n = payload.length;
		const ext = n < 126 ? 0 : n < 65536 ? 2 : 8;
		const out = new Uint8Array(6 + ext + n);
		out[0] = 0x80 | opcode;
		out[1] = 0x80 | (ext === 0 ? n : ext === 2 ? 126 : 127);
		if (ext === 2) view(out).setUint16(2, n);
		else if (ext === 8) view(out).setBigUint64(2, BigInt(n));
		const mask = crypto.getRandomValues(out.subarray(2 + ext, 6 + ext));
		for (let i = 0; i < n; i++) out[6 + ext + i] = payload[i] ^ mask[i & 3];
		write(out);
	}

	let closing = false; // our close frame has gone
	let closed = false; // the close has been reported
	let timer;
	const finish = (code, reason) => {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		drop();
		on.close(code, reason);
	};
	const close = (code, reason = '') => {
		if (closing || closed) return;
		closing = true;
		let payload = new Uint8Array(0);
		if (code !== undefined) {
			const why = encoder.encode(reason);
			payload = new Uint8Array(2 + why.length);
			view(payload).setUint16(0, code);
			payload.set(why, 2);
		}
		frame(CLOSE, payload);
		timer = setTimeout(() => finish(1006, ''), CLOSE_TIMEOUT);
	};
	// the server broke the protocol: say so, and give up on it
	const refuse = (code, why) => {
		on.error(why);
		close(code);
		finish(1006, '');
	};

	async function run() {
		// a fragmented message so far
		let parts = null;
		let kind = 0;
		let size = 0;
		for (;;) {
			const [b0, b1] = await take(2);
			const opcode = b0 & 0x0f;
			const fin = (b0 & 0x80) !== 0;
			let length = b1 & 0x7f;
			if (length === 126) length = view(await take(2)).getUint16(0);
			else if (length === 127) length = Number(view(await take(8)).getBigUint64(0));
			// no extension was offered, and a server does not mask
			if (b0 & 0x70 || b1 & 0x80) return refuse(1002, 'invalid websocket frame');
			if (size + length > MAX_MESSAGE) return refuse(1009, 'websocket message too large');
			const payload = await take(length);
			if (opcode === PING) {
				if (!closing) frame(PONG, payload);
				continue;
			}
			if (opcode === PONG) continue;
			if (opcode === CLOSE) {
				const code = length >= 2 ? view(payload).getUint16(0) : 1005;
				const reason = length > 2 ? new TextDecoder().decode(payload.subarray(2)) : '';
				close(length >= 2 ? code : undefined);
				return finish(code, reason);
			}
			if (opcode === CONTINUATION ? parts === null : parts !== null || (opcode !== TEXT && opcode !== BINARY)) return refuse(1002, 'invalid websocket frame');
			let data = payload;
			if (!fin) {
				if (parts === null) {
					parts = [];
					kind = opcode;
				}
				parts.push(payload);
				size += length;
				continue;
			}
			if (parts !== null) {
				parts.push(payload);
				data = concat(parts, size + length);
			}
			const text = (parts === null ? opcode : kind) === TEXT;
			parts = null;
			size = 0;
			if (!text) on.message(data);
			else {
				let decoded;
				try {
					decoded = decoder.decode(data);
				} catch {
					return refuse(1007, 'invalid UTF-8 in a websocket message');
				}
				on.message(decoded);
			}
		}
	}

	on.open(protocol);
	run().catch((e) => {
		if (closed) return;
		if (!closing) on.error(String(e));
		finish(1006, '');
	});

	return {
		send(data) {
			if (closing || closed) return;
			if (typeof data === 'string') frame(TEXT, encoder.encode(data));
			else frame(BINARY, new Uint8Array(data));
		},
		close,
	};
}
