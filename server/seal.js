// The server's end of the sealed relay (src/sw/seal.js has the other, and says
// what it is for): ECDH on P-256, AES-256-GCM under the hash of the shared
// point.
//
//   a value   base64url(iv 12 | ciphertext | tag 16), its label as AAD
//   bytes     iv 12 | ciphertext | tag 16
//   a body    iv 12, then records [length u32][ciphertext | tag], the iv
//             counting up. The last one has the length's top bit set, and that
//             bit is its AAD, so a cut body fails
import { createCipheriv, createDecipheriv, createECDH, createHash, randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';

const CIPHER = 'aes-256-gcm';
const RECORD = 64 << 10;
const MAX_SESSIONS = 4096;

function encrypt(key, iv, data, aad) {
	const c = createCipheriv(CIPHER, key, iv);
	if (aad !== undefined) c.setAAD(aad);
	return [c.update(data), c.final(), c.getAuthTag()];
}

function session(key) {
	const seal = (data, aad) => {
		const iv = randomBytes(12);
		return Buffer.concat([iv, ...encrypt(key, iv, data, aad)]);
	};
	const open = (data, aad) => {
		if (data.length < 28) throw new Error('not sealed');
		const d = createDecipheriv(CIPHER, key, data.subarray(0, 12), { authTagLength: 16 });
		if (aad !== undefined) d.setAAD(aad);
		d.setAuthTag(data.subarray(data.length - 16));
		return Buffer.concat([d.update(data.subarray(12, data.length - 16)), d.final()]);
	};
	return {
		seal,
		open,
		/** a string, as a value for a header */
		sealText: (text, label) => seal(Buffer.from(text), Buffer.from(label)).toString('base64url'),
		openText: (value, label) => open(Buffer.from(String(value), 'base64url'), Buffer.from(label)).toString(),
		/** a response body, as it streams from `source` (the upstream response) */
		body(source) {
			const iv = randomBytes(12);
			let n = 0;
			let ended = false;
			const record = (stream, data, last) => {
				const nonce = Buffer.from(iv);
				nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ n++) >>> 0, 8);
				const parts = encrypt(key, nonce, data, Buffer.from([last]));
				const length = Buffer.allocUnsafe(4);
				length.writeUInt32BE(((data.length + 16) | (last << 31)) >>> 0);
				ended = last === 1;
				stream.push(Buffer.concat([length, ...parts]));
			};
			const stream = new Transform({
				transform(chunk, _, done) {
					// (nothing more to come: this chunk's last record ends the body,
					// and no empty one has to follow)
					const final = source?.complete === true && source.readableLength === 0;
					for (let at = 0; at < chunk.length; at += RECORD) record(this, chunk.subarray(at, at + RECORD), final && at + RECORD >= chunk.length ? 1 : 0);
					done();
				},
				flush(done) {
					if (!ended) record(this, Buffer.alloc(0), 1);
					done();
				},
			});
			stream.push(iv);
			return stream;
		},
	};
}

/**
 * @param {string} [secret] what the key pair comes from: servers sharing one
 *   accept each other's clients, and one server keeps them across restarts.
 *   Random without it.
 */
export function createSealer(secret) {
	const ecdh = createECDH('prime256v1');
	if (secret) ecdh.setPrivateKey(createHash('sha256').update(secret).digest());
	else ecdh.generateKeys();
	const sessions = new Map(); // a client's public key, as sent -> its session
	return {
		publicKey: ecdh.getPublicKey(),
		/** the session of a client, from its public key (base64url); throws on a bad one */
		session(id) {
			let s = sessions.get(id);
			if (s === undefined) {
				const shared = ecdh.computeSecret(Buffer.from(String(id), 'base64url'));
				s = session(createHash('sha256').update(shared).digest());
				if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
				sessions.set(id, s);
			}
			return s;
		},
	};
}
