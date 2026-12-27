import { createConnection, isIP } from 'node:net';
import { createGuard } from './guard.js';

// Packet types
export const CONNECT = 0x01;
export const DATA = 0x02;
export const CONTINUE = 0x03;
export const CLOSE = 0x04;
export const INFO = 0x05;

// Close reasons
const VOLUNTARY = 0x02;
const NETWORK_ERROR = 0x03;
const INVALID_INFO = 0x41;
const UNREACHABLE = 0x42;
const NO_RESPONSE = 0x43;
const REFUSED = 0x44;
const BLOCKED = 0x48;
const THROTTLED = 0x49;

const STREAM_TCP = 0x01;
const INITIAL_WINDOW = 128;
const MAX_STREAMS = 2048;
// What a client sent and a server has not taken yet, for one stream and for
// all: the window counts packets, of any size, and nothing makes a client heed it
const MAX_STREAM_PENDING = 16 << 20;
const MAX_PENDING = 64 << 20;
// what a packet takes besides its payload, roughly
const PACKET_COST = 64;
const HOSTNAME_RE = /^[a-zA-Z0-9._\-:\[\]]+$/;

export function parsePacket(buf) {
	if (buf.length < 5) return null;
	return {
		type: buf[0],
		streamId: buf.readUInt32LE(1),
		payload: buf.subarray(5),
	};
}

export function buildPacket(type, streamId, payload) {
	const p = payload ?? Buffer.alloc(0);
	const buf = Buffer.allocUnsafe(5 + p.length);
	buf[0] = type;
	buf.writeUInt32LE(streamId, 1);
	if (p.length) p.copy(buf, 5);
	return buf;
}

export function buildInfo() {
	return buildPacket(INFO, 0, Buffer.from([2, 0]));
}

export function buildContinue(streamId, remaining) {
	const p = Buffer.alloc(4);
	p.writeUInt32LE(remaining, 0);
	return buildPacket(CONTINUE, streamId, p);
}

export function buildClose(streamId, reason) {
	return buildPacket(CLOSE, streamId, Buffer.from([reason]));
}

export function parseConnect(payload) {
	if (payload.length < 4) return null;
	return {
		streamType: payload[0],
		port: payload.readUInt16LE(1),
		hostname: payload.subarray(3).toString('utf8'),
	};
}

/**
 * a CONNECT's host as an http: URL has it (lower case, 127.1 as 127.0.0.1), so
 * that a filter's rules hold however it is written; null for what is no host
 */
function canonicalHost(h) {
	if (!h || h.length > 255 || !HOSTNAME_RE.test(h) || /^0x/i.test(h) || /^\d+$/.test(h)) return null;
	const v6 = isIP(h.replace(/^\[|\]$/g, '')) === 6;
	if (!v6 && /[:[\]]/.test(h)) return null;
	try {
		return new URL(`http://${v6 && !h.startsWith('[') ? `[${h}]` : h}/`).hostname;
	} catch {
		return null;
	}
}

/**
 * @param {object} ws  see acceptWebSocket
 * @param {{ guard?: ReturnType<typeof createGuard>, timeout?: number }} [opts]
 */
export function serveWisp(ws, { guard = createGuard(), timeout = 30000 } = {}) {
	const streams = new Map();
	let handshakeDone = false;
	// bytes (and packets' cost) no server has taken yet
	let pending = 0;
	// sockets not read from until the client has read what it was sent
	const stalled = new Set();
	let draining = false;
	const drained = () => {
		draining = false;
		for (const sock of stalled) sock.resume();
		stalled.clear();
	};

	ws.send(buildInfo());

	const send = (buf) => (ws.closed ? undefined : ws.send(buf));

	const forget = (id) => {
		const s = streams.get(id);
		if (!s) return false;
		streams.delete(id);
		s.socket.destroy();
		stalled.delete(s.socket);
		// (what was written is counted off as the socket lets go of it)
		if (s.buffer) pending -= s.pending;
		return true;
	};
	const closeStream = (id, reason) => {
		if (forget(id)) send(buildClose(id, reason));
	};

	const write = (id, s, chunk) => {
		const cost = chunk.length + PACKET_COST;
		s.socket.write(chunk, () => {
			pending -= cost;
			s.pending -= cost;
			s.queued--;
			// room is made as the server takes what there is, not as it arrives
			if (++s.taken < INITIAL_WINDOW / 2 || streams.get(id) !== s) return;
			s.taken = 0;
			send(buildContinue(id, Math.max(0, INITIAL_WINDOW - s.queued)));
		});
	};

	const connectStream = (id, info) => {
		if (streams.has(id)) return send(buildClose(id, INVALID_INFO));
		if (streams.size >= MAX_STREAMS) return send(buildClose(id, BLOCKED));
		const host = info.streamType === STREAM_TCP && info.port !== 0 ? canonicalHost(info.hostname) : null;
		if (host === null) return send(buildClose(id, INVALID_INFO));
		if (guard.refusal(new URL(`tcp://${host}:${info.port}`))) return send(buildClose(id, BLOCKED));

		const sock = createConnection({ host: host.replace(/^\[|\]$/g, ''), port: info.port, timeout, lookup: guard.lookup });
		// buffer: what arrived before the connection did; pending: bytes not
		// taken yet, queued: in how many packets, taken: packets since the last CONTINUE
		const stream = { socket: sock, buffer: [], pending: 0, queued: 0, taken: 0 };
		streams.set(id, stream);
		sock.setNoDelay(true);

		sock.on('connect', () => {
			// `timeout` is for connecting: an open stream may stay quiet (a
			// WebSocket between pings, a long poll)
			sock.setTimeout(0);
			if (ws.closed) return sock.destroy();
			send(buildContinue(id, INITIAL_WINDOW));
			const early = stream.buffer;
			stream.buffer = null;
			for (const chunk of early) write(id, stream, chunk);
		});

		sock.on('data', (chunk) => {
			if (send(buildPacket(DATA, id, chunk)) !== false) return;
			// (one full socket to the client is all the streams')
			if (!draining) ws.socket.once('drain', drained);
			draining = true;
			stalled.add(sock);
			sock.pause();
		});
		sock.on('end', () => closeStream(id, VOLUNTARY));
		sock.on('timeout', () => { sock.destroy(); closeStream(id, NO_RESPONSE); });
		sock.on('error', (err) => {
			let reason = NETWORK_ERROR;
			if (err.code === 'ECONNREFUSED') reason = REFUSED;
			else if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') reason = UNREACHABLE;
			else if (err.code === 'EDYPRIVATE') reason = BLOCKED;
			else if (err.code === 'ETIMEDOUT') reason = NO_RESPONSE;
			closeStream(id, reason);
		});
	};

	ws.onmessage = (msg) => {
		const pkt = parsePacket(msg);
		if (!pkt) return;

		if (!handshakeDone) {
			if (pkt.type === INFO && pkt.streamId === 0) {
				handshakeDone = true;
				send(buildContinue(0, INITIAL_WINDOW));
				return;
			}
			// v1 fallback: first non-INFO packet means no v2
			handshakeDone = true;
			send(buildContinue(0, INITIAL_WINDOW));
			// fall through to handle this packet
		}

		if (pkt.type === CONNECT) {
			const info = parseConnect(pkt.payload);
			if (!info) return send(buildClose(pkt.streamId, INVALID_INFO));
			connectStream(pkt.streamId, info);
		} else if (pkt.type === DATA) {
			const s = streams.get(pkt.streamId);
			if (!s) return;
			const cost = pkt.payload.length + PACKET_COST;
			if (s.pending + cost > MAX_STREAM_PENDING || pending + cost > MAX_PENDING) return closeStream(pkt.streamId, THROTTLED);
			pending += cost;
			s.pending += cost;
			s.queued++;
			if (s.buffer) s.buffer.push(pkt.payload);
			else write(pkt.streamId, s, pkt.payload);
		} else if (pkt.type === CLOSE) forget(pkt.streamId);
	};

	ws.onclose = () => {
		for (const s of streams.values()) s.socket.destroy();
		streams.clear();
		stalled.clear();
	};
}
