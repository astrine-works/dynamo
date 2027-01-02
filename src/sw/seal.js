// The service worker's end of the sealed relay. What the worker and the server
// say to each other (URLs, headers, cookies, bodies) is encrypted inside
// whatever carries it, so a CDN or reverse proxy that ends TLS in front of
// dynamo, and its logs, see none of it. The dynamo server itself does: it makes
// the request (conduit is for when it must not). Nor does this stop anything in
// between that rewrites what it serves, since it serves this code too.
//
// The format is described in server/seal.js.

const te = new TextEncoder();
const td = new TextDecoder();

export const base64url = (bytes) => {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unbase64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

const join = (a, b) => {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
};
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };

async function generate() {
	const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
	return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

async function session(pair, serverKey) {
	const theirs = await crypto.subtle.importKey('raw', serverKey, ECDH, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, pair.privateKey, 256));
	const key = await crypto.subtle.importKey('raw', await sha256(shared), 'AES-GCM', false, ['encrypt', 'decrypt']);
	const ivSecret = await sha256(join(te.encode('iv'), shared));
	// most requests carry the same header lists as the one before
	const sealed = new Map();

	const encrypt = async (iv, data, additionalData) =>
		new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, ...(additionalData && { additionalData }) }, key, data));
	const decrypt = async (iv, data, additionalData) =>
		new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, ...(additionalData && { additionalData }) }, key, data));

	return {
		/** this worker's public key, which the server derives the same key from */
		id: base64url(pair.publicKey),
		async seal(data, aad) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			return join(iv, await encrypt(iv, data, aad));
		},
		open: (data, aad) => decrypt(data.subarray(0, 12), data.subarray(12), aad),
		// the iv comes from the text: the same request is the same bytes, which
		// the browser's HTTP cache needs to know it again
		sealText(text, label) {
			const named = `${label}\0${text}`;
			let value = sealed.get(named);
			if (value === undefined) {
				value = (async () => {
					const iv = (await sha256(join(ivSecret, te.encode(named)))).subarray(0, 12);
					return base64url(join(iv, await encrypt(iv, te.encode(text), te.encode(label))));
				})();
				if (sealed.size >= 256) sealed.delete(sealed.keys().next().value);
				sealed.set(named, value);
			}
			return value;
		},
		async openText(value, label) {
			const b = unbase64url(value);
			return td.decode(await decrypt(b.subarray(0, 12), b.subarray(12), te.encode(label)));
		},
		/** a sealed body's TransformStream back to the bytes */
		body() {
			let held = new Uint8Array(0);
			let iv = null;
			let n = 0;
			let ended = false;
			return new TransformStream({
				async transform(chunk, out) {
					held = held.length ? join(held, chunk) : chunk;
					let at = 0;
					if (iv === null) {
						if (held.length < 12) return;
						iv = held.slice(0, 12);
						at = 12;
					}
					while (held.length - at >= 4) {
						const word = new DataView(held.buffer, held.byteOffset + at).getUint32(0);
						const length = word & 0x7fffffff;
						if (held.length - at - 4 < length) break;
						const record = held.subarray(at + 4, at + 4 + length);
						at += 4 + length;
						const nonce = iv.slice();
						const v = new DataView(nonce.buffer);
						v.setUint32(8, (v.getUint32(8) ^ n++) >>> 0);
						ended = word >>> 31 === 1;
						const data = await decrypt(nonce, record, new Uint8Array([ended ? 1 : 0]));
						if (data.length) out.enqueue(data);
					}
					held = held.slice(at);
				},
				flush() {
					if (!ended || held.length) throw new TypeError('the response was cut short');
				},
			});
		},
	};
}

/**
 * @param {{ url: string, keep?: { get(): Promise<object | null | undefined>, put(pair: object): void } }} o
 *   `url`: where the server says its public key. `keep`: where this worker's
 *   own pair outlives it (a new pair would miss everything the HTTP cache has)
 */
export function createSeal({ url, keep }) {
	let current = null;
	let pair = null;
	const start = async () => {
		pair ??= (async () => {
			const kept = await keep?.get();
			if (kept) return kept;
			const made = await generate();
			keep?.put(made);
			return made;
		})();
		const res = await fetch(url, { cache: 'no-store', credentials: 'omit', mode: 'same-origin' });
		if (!res.ok) throw new Error(`no relay key (${res.status})`);
		return session(await pair, new Uint8Array(await res.arrayBuffer()));
	};
	return {
		session() {
			if (current === null) {
				current = start();
				current.catch(() => (current = null));
			}
			return current;
		},
		/** the server no longer has the key `stale` was made with */
		async forget(stale) {
			const was = current;
			if (was !== null && (await was.catch(() => null)) === stale && current === was) current = null;
		},
	};
}
