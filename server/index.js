// dynamo's server half: the relay and the static files, with no dependencies.
//
//   import { dynamo } from 'dynamo-proxy';
//   const dy = dynamo();                       // serves /dynamo/
//   http.createServer((req, res) => dy.handle(req, res) || app(req, res))
//       .on('upgrade', (req, sock, head) => dy.upgrade(req, sock, head) || sock.destroy());
//
// or with express: app.use(dy.middleware) and server.on('upgrade', dy.upgrade).
//
// The relay is deliberately dumb and stateless. The service worker sends
// GET|POST|... <base>r?u=<url> with the page's request headers in `x-dy`
// (the ones that may change a response) and `x-dy-n` (the ones that may not:
// referer, sec-fetch-*). The upstream response comes back with its status,
// its cache headers and its Content-Encoding as real headers, so the
// browser's own HTTP cache and decompressor do their work, and with every
// header it had, Set-Cookie included, listed in `x-dy-h` for the worker.
// Redirects are answered with 200 and `x-dy-status`, so the worker decides
// what a redirect means for the page.
//
// Everything relayed is a stranger's bytes on the proxy's own origin, which
// holds every site's cookies: <base>r answers the worker's fetches only, and
// no response can run as a document unless the worker makes it one.
import { readFileSync, statSync } from 'node:fs';
import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import zlib, { brotliCompress, brotliCompressSync, brotliDecompress, gunzip, gzip, gzipSync, inflate, constants as zc } from 'node:zlib';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '../src/shared/cookie.js';
import { createCodec } from '../src/shared/url.js';
import { createRewriter } from '../src/shared/rewrite.js';
import { readScript, readStyle } from '../src/shared/charset.js';
import { css } from '../src/shared/html.js';
import { acceptWebSocket, serveMux } from './mux.js';
import { createUpstream, requestPath, MAX_HEADER_SIZE } from './upstream.js';
import { createImpersonating } from './impersonate.js';
import { serveWisp } from './wisp.js';
import { startTurn } from './turn.js';

export const distPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const HOP = new Set([
	'connection',
	'keep-alive',
	'proxy-connection',
	'transfer-encoding',
	'te',
	'trailer',
	'upgrade',
	'host',
]);
// of a WebSocket handshake's headers, the ones that are not about the proxy's
// own origin (its cookies, its authorization)
const WS_SENT = new Set(['user-agent', 'accept', 'accept-language', 'accept-encoding', 'pragma', 'cache-control', 'connection', 'upgrade', 'sec-websocket-version', 'sec-websocket-key', 'sec-websocket-extensions', 'sec-websocket-protocol', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']);
/** Sec-Fetch-Site for a socket to `url` from `origin` */
function fetchSite(origin, url) {
	try {
		const from = new URL(origin);
		const to = new URL(`http${url.href.slice(2)}`);
		if (from.origin === to.origin) return 'same-origin';
		return from.protocol === to.protocol && site(from.hostname) === site(to.hostname) ? 'same-site' : 'cross-site';
	} catch {
		return 'cross-site';
	}
}
// response headers the browser itself should see on the relay's response
const PASS = new Set([
	'content-type',
	'content-encoding',
	'content-length',
	'cache-control',
	'expires',
	'etag',
	'last-modified',
	'age',
	'date',
	'content-range',
	'accept-ranges',
	'content-language',
	'pragma',
]);
// (async: these run in libuv's thread pool, off the event loop)
const DECODE = { gzip: promisify(gunzip), br: promisify(brotliDecompress), deflate: promisify(inflate) };
// (Node 22.15 on; a named import of it would fail to load before that)
if (zlib.zstdDecompress) DECODE.zstd = promisify(zlib.zstdDecompress);
// for what is compressed while its request waits: fast levels
const ENCODE = {
	br: (body) => promisify(brotliCompress)(body, { params: { [zc.BROTLI_PARAM_QUALITY]: 4 } }),
	gzip: (body) => promisify(gzip)(body, { level: 6 }),
};
/** the coding to answer in, br or gzip, or null: the higher q wins, br a tie */
function pickCoding(header) {
	const q = (name) => {
		const m = new RegExp(`(?:^|,)\\s*${name}\\s*(?:;\\s*q=([\\d.]+))?\\s*(?:,|$)`, 'i').exec(header);
		return m ? Number(m[1] ?? 1) : 0;
	};
	const [br, gz] = [q('br'), q('gzip')];
	if (br > 0 && br >= gz) return 'br';
	return gz > 0 ? 'gzip' : null;
}

const MIME = {
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.map': 'application/json',
	'.html': 'text/html; charset=utf-8',
	'.json': 'application/json',
	'.css': 'text/css',
	'.wasm': 'application/wasm',
};

// Everything that is not public unicast. A BlockList holds IPv4 rules against
// IPv4-mapped IPv6 too, however it is written. Each IPv4 range is listed again
// under NAT64's prefix: a DNS64 network resolves every IPv4-only site into
// that prefix, so it cannot be refused whole.
const PRIVATE = new BlockList();
for (const [net, bits] of [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10], // carrier-grade NAT
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24], // documentation
	['192.88.99.0', 24], // 6to4 anycast
	['192.168.0.0', 16],
	['198.18.0.0', 15], // benchmarking
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 3], // multicast, reserved, broadcast
]) {
	PRIVATE.addSubnet(net, bits, 'ipv4');
	PRIVATE.addSubnet(`64:ff9b::${net}`, 96 + bits, 'ipv6');
}
for (const [net, bits] of [
	['::', 96], // unspecified, loopback, IPv4-compatible
	['::ffff:0:0:0', 96], // IPv4-translated
	['64:ff9b:1::', 48], // local-use NAT64
	['100::', 64], // discard
	['2001::', 23], // IETF protocols, Teredo among them
	['2001:db8::', 32],
	['2002::', 16], // 6to4: an IPv4 address in disguise
	['3fff::', 20],
	['5f00::', 16],
	['fc00::', 7],
	['fe80::', 10],
	['fec0::', 10],
	['ff00::', 8],
])
	PRIVATE.addSubnet(net, bits, 'ipv6');

/** is this address one a page may not reach? (true for what is no address) */
export function isPrivate(ip) {
	const family = isIP(ip);
	return !family || PRIVATE.check(ip.split('%', 1)[0], family === 6 ? 'ipv6' : 'ipv4');
}

/** a URL naming a private address outright: no DNS lookup will see it */
function privateLiteral(url) {
	const host = url.hostname.replace(/^\[|\]$/g, '');
	return isIP(host) !== 0 && isPrivate(host);
}

const TOKEN = /^[\w!#$%&'*+.^`|~-]+$/;

// Node writes a header string one byte per char, and throws on what has no
// byte. Text from a page (a cookie its script set) goes out as UTF-8, as a
// browser sends it; what is bytes already (an upstream's Set-Cookie coming
// back) stays as it is, cookie by cookie.
const utf8 = (s) => (/[^\x00-\xff]/.test(s) ? Buffer.from(s).toString('latin1') : s);
const headerValue = (name, value) => (name === 'cookie' ? value.replace(/[^;]+/g, utf8) : utf8(value)).replace(/[\x00-\x08\x0a-\x1f\x7f]+/g, ' ');

/** the worker's list of request headers, [name, value][]; null when it is anything else */
const headerList = (list) => (Array.isArray(list) && list.every((e) => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string') ? list : null);

/** one of the page's headers onto an upstream request */
function addHeader(headers, name, value) {
	const k = name.toLowerCase();
	// (the length is the body's, which is measured here)
	if (HOP.has(k) || k === 'content-length' || k.startsWith('x-dy') || !TOKEN.test(k)) return;
	const v = headerValue(k, value);
	if (k === 'cookie' && headers.cookie) headers.cookie += `; ${v}`;
	else headers[k] = v;
}

// the direct responses that may go without a sandbox: scripts (a worker's is
// refused under one) and PDFs (so is the viewer). Neither renders as a page
// of this origin. A comma would make it a list, whose last type wins
const UNSANDBOXED = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|application\/pdf)\s*(?:;[^,]*)?$/i;

/**
 * @param {object} [opts]
 * @param {string} [opts.base] the URL directory dynamo is served from ('/dynamo/')
 * @param {boolean} [opts.allowPrivate] let pages reach private/loopback addresses
 * @param {false | { port?: number, bindHost?: string, externalIp?: string }} [opts.turn] the TURN server a page's WebRTC relays through (started on the first
 *   page that asks for it; UDP 3478, or a free port when that is taken). Set `externalIp` to the address peers reach this machine at when it is
 *   not the first non-loopback one. `false` turns WebRTC off.
 * @param {string} [opts.dist] where the built client files are
 * @param {number} [opts.timeout] ms an upstream has to connect and start its response (30000); a response under way may stay quiet
 * @param {boolean} [opts.impersonate] send https requests with the TLS and HTTP/2
 *   fingerprint of the requesting browser, through curl-impersonate (on by
 *   default where its curl_firefoxNN / curl_chromeNN commands are in PATH)
 * @param {(url: URL, req: import('node:http').IncomingMessage) => boolean} [opts.filter]
 *   return false to refuse a destination
 */
export function dynamo(opts = {}) {
	const base = opts.base ?? '/dynamo/';
	const allowPrivate = !!opts.allowPrivate;
	/** the TURN server, started by the first page that wants WebRTC */
	let turnStart = null;
	const turn = () => (turnStart ??= opts.turn === false ? Promise.resolve(null) : startTurn({ ...opts.turn, isPrivate, allowPrivate }).catch(() => null));
	const dist = opts.dist ?? distPath;
	const timeout = opts.timeout ?? 30000;
	const prefix = `${base}~/`;
	const codecs = new Map();
	const codecFor = (codec) => {
		let c = codecs.get(codec);
		if (!c) codecs.set(codec, (c = createCodec({ prefix, origin: 'http://dynamo.invalid', codec })));
		return c;
	};
	const agentOpts = { keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000, scheduling: 'lifo' };
	const lookup = (host, o, cb) =>
		dns.lookup(host, o, (err, addr, family) => {
			if (err) return cb(err);
			const list = Array.isArray(addr) ? addr : [{ address: addr, family }];
			if (!allowPrivate && list.some((x) => isPrivate(x.address))) {
				const e = new Error(`refusing private address for ${host}`);
				e.code = 'EDYPRIVATE';
				return cb(e);
			}
			cb(null, addr, family);
		});
	const http = new HttpAgent({ ...agentOpts, lookup });
	// these connections speak HTTP/1.1, and say so in the TLS handshake
	const https = new HttpsAgent({ ...agentOpts, lookup, ALPNProtocols: ['http/1.1'] });
	const nodeUpstream = createUpstream({ httpAgent: http, httpsAgent: https, lookup, timeout });
	// Requests that look, on the wire, like the browser that made them (see
	// impersonate.js). Where curl-impersonate is not installed, or the browser is
	// not one it has a profile for, the plain upstream answers.
	const impersonating = opts.impersonate === false ? null : createImpersonating({ lookup, timeout, profiles: opts.impersonateProfiles });
	const upstream = (url, method, headers) => (impersonating?.available && impersonating.for(url, method, headers)) || nodeUpstream(url, method, headers);

	// --- static files ------------------------------------------------------
	const files = new Map();
	// The conduit's TLS clients, Epoxy (AGPL-3.0-only) and libcurl.js
	// (LGPL-3.0-or-later), are not part of this package: each is served from the
	// optional dependency the operator installed, when there is one
	const CLIENTS = { 'epoxy.js': '@mercuryworkshop/epoxy-tls/epoxy-bundled', 'libcurl.js': 'libcurl.js/bundled' };
	const clientPaths = new Map();
	const clientPath = (name) => {
		let path = clientPaths.get(name);
		if (path === undefined) {
			try {
				path = fileURLToPath(import.meta.resolve(CLIENTS[name]));
			} catch {
				path = null;
			}
			clientPaths.set(name, path);
		}
		return path;
	};
	function file(name) {
		let f = files.get(name);
		if (f !== undefined && !opts.watch) return f;
		const path = Object.hasOwn(CLIENTS, name) ? clientPath(name) : join(dist, name);
		if (!name || name.includes('..') || !path) return null;
		let st;
		try {
			st = statSync(path);
		} catch {
			return null;
		}
		if (!st.isFile()) return null;
		// Watch mode re-stats every request so a rebuild is picked up at
		// once, but an unchanged file keeps its compressed forms: without
		// this, every request re-pays the brotli pass (~200ms on client.js).
		if (f !== undefined && f.mtimeMs === st.mtimeMs && f.size === st.size) return f;
		const body = readFileSync(path);
		f = {
			body,
			br: opts.watch && body.length > 512 ? brotliCompressSync(body, brotliOptions(body)) : null,
			gz: opts.watch && body.length > 512 ? gzipSync(body, { level: 9 }) : null,
			type: MIME[extname(name)] ?? 'application/octet-stream',
			etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 16)}"`,
			mtimeMs: st.mtimeMs,
			size: st.size,
		};
		files.set(name, f);
		if (!opts.watch && body.length > 512) f.pending = compress(f);
		return f;
	}
	// (the 1.7 MB Epoxy takes two seconds at 11: 6 is 50x quicker for 10% more bytes)
	const brotliOptions = (body) => ({ params: { [zc.BROTLI_PARAM_QUALITY]: body.length > 262144 ? 6 : 11 } });
	/** fills in f.br and f.gz off the event loop; a coding that fails stays null */
	async function compress(f) {
		const [br, gz] = await Promise.allSettled([promisify(brotliCompress)(f.body, brotliOptions(f.body)), promisify(gzip)(f.body, { level: 9 })]);
		f.br = br.value ?? null;
		f.gz = gz.value ?? null;
		f.pending = null;
	}
	// the built files are compressed now, not in the first request for each: one
	// at a time, to leave the thread pool to DNS lookups
	let closed = false;
	if (!opts.watch)
		(async () => {
			for (const name of await readdir(dist)) {
				if (closed) return;
				if (name.endsWith('.js')) await file(name)?.pending;
			}
		})().catch(() => {}); // (no dist, or an unreadable file: left to the request for it)
	function serveFile(req, res, name, versioned) {
		const f = file(name);
		if (!f) return false;
		res.setHeader('content-type', f.type);
		res.setHeader('etag', f.etag);
		res.setHeader('vary', 'accept-encoding');
		// the service worker must always be checked; the rest is versioned by etag
		res.setHeader(
			'cache-control',
			name === 'sw.js' ? 'no-cache' : versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=60, stale-while-revalidate=3600',
		);
		if (name === 'sw.js') res.setHeader('service-worker-allowed', base);
		if (req.headers['if-none-match'] === f.etag) {
			res.statusCode = 304;
			res.end();
			return true;
		}
		if (f.pending) f.pending.then(() => sendFile(req, res, f));
		else sendFile(req, res, f);
		return true;
	}
	function sendFile(req, res, f) {
		const ae = String(req.headers['accept-encoding'] ?? '');
		let body = f.body;
		if (f.br && /\bbr\b/.test(ae)) {
			res.setHeader('content-encoding', 'br');
			body = f.br;
		} else if (f.gz && /\bgzip\b/.test(ae)) {
			res.setHeader('content-encoding', 'gzip');
			body = f.gz;
		}
		res.setHeader('content-length', body.length);
		res.end(req.method === 'HEAD' ? undefined : body);
	}

	// --- the relay ---------------------------------------------------------
	function parseMeta(v) {
		if (!v) return [];
		try {
			return headerList(JSON.parse(decodeURIComponent(v)));
		} catch {
			return null;
		}
	}

	function fail(res, status, message) {
		if (res.headersSent) return res.destroy();
		res.writeHead(status, { 'content-type': 'text/plain', 'x-dy-error': message, 'cache-control': 'no-store' });
		res.end(message);
	}

	// A markup document for <object> or <embed>: no service worker sees these
	// requests, so no runtime can stand guard in them. Its URLs are rewritten
	// here, and nothing in it may run or load from anywhere but the proxy.
	const INERT_CSP = "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline' data:; script-src 'none'";
	function inertDocument(r, res, url, type, headers) {
		let decoder;
		try {
			decoder = new TextDecoder(/;\s*charset=["']?([^;"'\s]+)/i.exec(type)?.[1] ?? 'utf-8');
		} catch {
			decoder = new TextDecoder();
		}
		const rw = createRewriter(codecFor('plain'), { full: true });
		const doc = rw.document(url.href, { inject: '', full: true, xml: /xml/i.test(type) });
		// (URLs come out on the codec's stand-in origin: path form is the proxy's)
		const put = (s) => s && res.write(s.replace(/(?:http:)?\/\/dynamo\.invalid(?=\/)/g, ''));
		delete headers['content-length'];
		headers['content-type'] = `${type.split(';', 1)[0]}; charset=utf-8`;
		headers['content-security-policy'] = INERT_CSP;
		try {
			res.writeHead(r.statusCode, headers);
		} catch {
			r.resume();
			return fail(res, 502, 'bad upstream headers');
		}
		r.on('data', (chunk) => put(doc.write(decoder.decode(chunk, { stream: true }))));
		r.on('end', () => {
			put(doc.write(decoder.decode()) + doc.end());
			res.end();
		});
		r.on('error', () => res.destroy());
	}

	/** a script or stylesheet for a context no worker controls, rewritten as the worker would have */
	function rewritten(r, res, url, codec, dest, headers) {
		const chunks = [];
		r.on('data', (c) => chunks.push(c));
		r.on('error', () => res.destroy());
		r.on('end', async () => {
			let body = Buffer.concat(chunks);
			let encoding = null;
			try {
				// (identity was asked for; not every server listens)
				const coding = (r.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
				if (coding !== 'identity') body = await DECODE[coding](body);
				const rw = createRewriter(codecFor(codec), { full: true });
				const type = headers['content-type'] ?? '';
				const source = dest === 'style' ? readStyle(body, type) : readScript(body, type);
				const out = dest === 'style' ? css(source.text, (u) => rw.nav(u, url.href, 'sub'), (sel) => rw.select(sel, url.href)) : rw.js(source.text, url.href);
				// (URLs come out on the codec's stand-in origin: path form is the proxy's)
				body = source.write(out.replace(/(?:http:)?\/\/dynamo\.invalid(?=\/)/g, '')) ?? body;
				encoding = body.length > 512 ? pickCoding(String(res.req.headers['accept-encoding'] ?? '')) : null;
				if (encoding) body = await ENCODE[encoding](body);
			} catch {
				return fail(res, 502, 'could not rewrite the response');
			}
			if (res.destroyed) return;
			delete headers['content-encoding'];
			if (encoding) headers['content-encoding'] = encoding;
			headers.vary = `${headers.vary}, accept-encoding`;
			headers['content-length'] = body.length;
			try {
				res.writeHead(r.statusCode, headers);
			} catch {
				return fail(res, 502, 'bad upstream headers');
			}
			res.end(body);
		});
	}

	/** `uncontrolled`: the codec of a proxied URL asked for without the worker, else null (the worker's own fetch) */
	function relay(req, res, target, uncontrolled = null, inert = false) {
		const direct = uncontrolled !== null;
		// what such a context runs or applies has to be rewritten here
		const source = direct && /^(?:script|style)$/.test(req.headers['sec-fetch-dest']) ? req.headers['sec-fetch-dest'] : null;
		let url;
		try {
			url = new URL(target);
		} catch {
			return fail(res, 400, 'bad url');
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail(res, 400, 'bad scheme');
		if (opts.filter && opts.filter(url, req) === false) return fail(res, 403, 'refused');
		if (!allowPrivate && privateLiteral(url)) return fail(res, 403, 'refusing private address');

		const headers = {};
		if (direct) {
			// a request no service worker saw: what the browser sent, minus what
			// describes the proxy
			for (const h of ['accept', 'range', 'content-type', 'accept-language', 'user-agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'])
				if (req.headers[h]) addHeader(headers, h, req.headers[h]);
		} else {
			const keyed = parseMeta(req.headers['x-dy']);
			const loose = parseMeta(req.headers['x-dy-n']);
			if (!keyed || !loose) return fail(res, 400, 'bad request metadata');
			for (const [k, v] of keyed) addHeader(headers, k, v);
			for (const [k, v] of loose) addHeader(headers, k, v);
		}
		// what the browser itself knows best
		if (!headers['user-agent'] && req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
		if (!headers['accept-language'] && req.headers['accept-language'])
			headers['accept-language'] = req.headers['accept-language'];
		// (what is rewritten here has to arrive as text)
		headers['accept-encoding'] = inert || source ? 'identity' : req.headers['accept-encoding'] || 'gzip, deflate, br';
		// the browser revalidating its cached copy of this relay response
		const browserConditional = !!(req.headers['if-none-match'] || req.headers['if-modified-since']);
		if (req.headers['if-none-match']) headers['if-none-match'] = req.headers['if-none-match'];
		if (req.headers['if-modified-since']) headers['if-modified-since'] = req.headers['if-modified-since'];
		if (req.headers['content-length'] && req.method !== 'GET' && req.method !== 'HEAD') headers['content-length'] = req.headers['content-length'];
		if (req.headers['content-type'] && !headers['content-type']) headers['content-type'] = req.headers['content-type'];
		headers.host = url.host;

		const up = upstream(url, req.method, headers);
		up.on('timeout', () => up.destroy(new Error('upstream timeout')));
		up.on('error', (e) => fail(res, 502, e.code === 'EDYPRIVATE' ? 'refusing private address' : `upstream: ${e.code || e.message}`));
		up.on('response', (r) => {
			const status = r.statusCode;
			const out = {};
			const raw = [];
			// (x-dy-k: a secret of the worker's. Without it a page could ask the
			// HTTP cache for a response, Set-Cookie lines in x-dy-h and all)
			const vary = ['x-dy', 'x-dy-k'];
			for (let k = 0; k < r.rawHeaders.length; k += 2) {
				const name = r.rawHeaders[k];
				const value = r.rawHeaders[k + 1];
				const lower = name.toLowerCase();
				raw.push([name, value]);
				if (lower === 'vary') vary.push(value);
				else if (PASS.has(lower)) out[lower] = value;
			}
			out.vary = vary.join(', ');
			out['x-dy-h'] = encodeURIComponent(JSON.stringify(raw));
			if (r.statusMessage) out['x-dy-st'] = encodeURIComponent(r.statusMessage);
			let code = status;
			if (direct) {
				delete out['x-dy-h'];
				delete out['x-dy-st'];
				if (status >= 300 && status < 400 && status !== 304) {
					const loc = r.headers.location;
					let to = null;
					try {
						to = loc ? codecFor('plain').path(new URL(loc, url)) : null;
					} catch {}
					r.resume();
					res.writeHead(to ? 302 : 502, to ? { location: to, 'cache-control': 'no-store' } : {});
					return res.end();
				}
			} else if ((status >= 300 && status < 400 && !(status === 304 && browserConditional)) || status < 200) {
				out['x-dy-status'] = String(status);
				code = 200;
			}
			if (status === 304 && browserConditional) {
				// the browser keeps the headers it cached with the full response
				delete out['content-length'];
				delete out['x-dy-h'];
				delete out['x-dy-st'];
			}
			// whatever renders this from here (a browser that sends no Sec-Fetch,
			// an <object>'s error page, a cached copy) gets no scripts and an
			// opaque origin. (A 304 leaves the cached response's headers alone.)
			if (status !== 304 && !(direct && UNSANDBOXED.test(out['content-type'] ?? ''))) out['content-security-policy'] = 'sandbox';
			const type = r.headers['content-type'] ?? '';
			if (inert && code === 200 && req.method === 'GET' && /(?:html|xml)/i.test(type)) return inertDocument(r, res, url, type, out);
			if (source && code === 200 && req.method === 'GET') return rewritten(r, res, url, uncontrolled, source, out);
			// a HEAD's or a 204/304's body is empty; keep content-length honest
			try {
				res.writeHead(code, out);
			} catch {
				return fail(res, 502, 'bad upstream headers');
			}
			r.pipe(res);
			r.on('error', () => res.destroy());
		});
		// (bodies are small enough to hand over whole, which HTTP/2 prefers)
		if (req.method === 'GET' || req.method === 'HEAD') up.end();
		else {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => up.end(Buffer.concat(chunks)));
		}
		res.on('close', () => {
			if (!res.writableFinished) up.destroy();
		});
	}

	// --- the multiplexed relay (one WebSocket, many requests) --------------
	function muxStart(req, meta, body, out) {
		let url;
		try {
			url = new URL(meta?.u);
		} catch {
			return out.error('bad url');
		}
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return out.error('bad scheme');
		if (opts.filter && opts.filter(url, req) === false) return out.error('refused');
		if (!allowPrivate && privateLiteral(url)) return out.error('refusing private address');
		const method = meta.m || 'GET';
		const list = headerList(meta.h || []);
		if (!list || typeof method !== 'string' || !TOKEN.test(method) || method.toUpperCase() === 'CONNECT') return out.error('bad request');
		const headers = {};
		for (const [k, v] of list) addHeader(headers, k, v);
		if (!headers['user-agent'] && req.headers['user-agent']) headers['user-agent'] = req.headers['user-agent'];
		if (!headers['accept-language'] && req.headers['accept-language']) headers['accept-language'] = req.headers['accept-language'];
		headers['accept-encoding'] = typeof meta.ae === 'string' && meta.ae ? headerValue('accept-encoding', meta.ae) : 'gzip, deflate';
		if (body) headers['content-length'] = String(body.length);
		headers.host = url.host;
		const up = upstream(url, method, headers);
		out.onabort = () => up.destroy();
		up.on('timeout', () => up.destroy(new Error('upstream timeout')));
		up.on('error', (e) => out.error(e.code === 'EDYPRIVATE' ? 'refusing private address' : `upstream: ${e.code || e.message}`));
		up.on('response', (r) => {
			const raw = [];
			for (let k = 0; k < r.rawHeaders.length; k += 2) raw.push([r.rawHeaders[k], r.rawHeaders[k + 1]]);
			out.head({ s: r.statusCode, t: r.statusMessage || '', h: raw });
			r.on('data', (chunk) => {
				if (out.data(chunk) === false) {
					r.pause();
					out.drain(() => r.resume());
				}
			});
			r.on('end', () => out.end());
			r.on('error', (e) => out.error(String(e.message)));
		});
		up.end(body ?? undefined);
	}

	// --- websockets: a socket splice after the upstream handshake ----------
	function wsUpgrade(req, socket, head, params) {
		// (a reset before the splice is in place would otherwise be uncaught)
		socket.on('error', () => socket.destroy());
		let url;
		try {
			url = new URL(params.get('u'));
		} catch {
			return socket.destroy();
		}
		if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return socket.destroy();
		if (opts.filter && opts.filter(url, req) === false) return socket.destroy();
		if (!allowPrivate && privateLiteral(url)) return socket.destroy();
		if (!req.headers['sec-websocket-key']) return socket.destroy();
		const secure = url.protocol === 'wss:';
		const connect = (grant) => {
			if (socket.destroyed) return;
			// the cookies are for the URL the worker named, sent with the origin
			// it found the page to have
			const granted = grant?.url === params.get('u') ? grant : null;
			const origin = String(granted?.origin || (params.get('o') ?? ''));
			splice(url, secure, wsHeaders(req, url, origin, String(granted?.cookie || '')), socket, head);
		};
		const ticket = params.get('t');
		if (ticket) redeem(ticket, connect);
		else connect(null);
	}

	// The handshake as the browser wrote it to us, names, order and all, for the
	// real host and the page's origin: one made up here is nobody's browser, and
	// bot defences in front of a socket refuse it (Discord's answers 403)
	function wsHeaders(req, url, origin, cookie) {
		const headers = {};
		let due = cookie !== '';
		const giveCookie = () => {
			if (due) headers.Cookie = headerValue('cookie', cookie);
			due = false;
		};
		// (where each engine writes Cookie)
		const before = /\bFirefox\//.test(req.headers['user-agent'] ?? '') ? 'connection' : 'accept-language';
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			const name = req.rawHeaders[i];
			const lower = name.toLowerCase();
			if (lower === 'host') headers[name] = url.host;
			else if (lower === 'origin') {
				if (origin) headers[name] = headerValue('origin', origin);
			} else if (lower === 'sec-fetch-site') headers[name] = fetchSite(origin, url);
			else if (WS_SENT.has(lower)) headers[name] = req.headers[lower];
			if (lower === before) giveCookie();
		}
		giveCookie();
		if (origin && !('origin' in req.headers)) headers.Origin = headerValue('origin', origin);
		return headers;
	}

	// what the service worker says of a WebSocket (a ticket the page made up,
	// POSTed to <base>wt) and the upgrade naming it arrive in either order
	const tickets = new Map(); // ticket -> the worker's word, or the upgrade waiting for it
	function hold(ticket, value) {
		tickets.set(ticket, value);
		setTimeout(() => tickets.get(ticket) === value && tickets.delete(ticket), 30e3).unref();
	}
	function grantTicket(grant) {
		const held = tickets.get(grant.t);
		if (typeof held !== 'function') return hold(grant.t, grant);
		tickets.delete(grant.t);
		held(grant);
	}
	function redeem(ticket, use) {
		const held = tickets.get(ticket);
		if (typeof held === 'object') {
			tickets.delete(ticket);
			return use(held);
		}
		// (no word: the socket goes without cookies)
		const late = setTimeout(() => {
			tickets.delete(ticket);
			use(null);
		}, 5000);
		tickets.set(ticket, (grant) => {
			clearTimeout(late);
			use(grant);
		});
	}
	function takeTicket(req, res) {
		const chunks = [];
		let size = 0;
		req.on('data', (c) => {
			chunks.push(c);
			if ((size += c.length) > 1 << 20) req.destroy();
		});
		req.on('end', () => {
			try {
				const grant = JSON.parse(Buffer.concat(chunks).toString());
				if (typeof grant?.t === 'string') grantTicket(grant);
			} catch {}
			res.writeHead(204, { 'cache-control': 'no-store' }).end();
		});
	}

	function splice(url, secure, headers, socket, head) {
		const up = (secure ? httpsRequest : httpRequest)({
			host: url.hostname.replace(/^\[|\]$/g, ''),
			port: url.port || (secure ? 443 : 80),
			path: requestPath(url),
			headers,
			lookup,
			// a connection of its own: a pooled one was not looked up by us
			agent: false,
			servername: isIP(url.hostname) ? undefined : url.hostname,
			...(secure ? { ALPNProtocols: ['http/1.1'] } : {}),
			timeout,
			maxHeaderSize: MAX_HEADER_SIZE,
		});
		up.on('timeout', () => up.destroy());
		up.on('error', () => socket.destroy());
		up.on('response', (r) => {
			socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
			r.resume();
		});
		up.on('upgrade', (r, upSocket, upHead) => {
			let lines = `HTTP/1.1 101 Switching Protocols\r\n`;
			for (let k = 0; k < r.rawHeaders.length; k += 2) {
				const name = r.rawHeaders[k].toLowerCase();
				if (name === 'upgrade' || name === 'connection' || name.startsWith('sec-websocket-'))
					lines += `${r.rawHeaders[k]}: ${r.rawHeaders[k + 1]}\r\n`;
			}
			socket.write(`${lines}\r\n`);
			if (upHead?.length) socket.write(upHead);
			if (head?.length) upSocket.write(head);
			// `timeout` was for the handshake: a socket may sit quiet
			upSocket.setTimeout(0);
			upSocket.setNoDelay(true);
			socket.setNoDelay?.(true);
			upSocket.pipe(socket);
			socket.pipe(upSocket);
			const done = () => {
				upSocket.destroy();
				socket.destroy();
			};
			upSocket.on('error', done);
			socket.on('error', done);
			upSocket.on('close', done);
			socket.on('close', done);
		});
		up.end();
	}

	/** handle a request under base; returns false when it is not ours */
	function handle(req, res) {
		const u = req.url;
		if (!u.startsWith(base)) return false;
		const q = u.indexOf('?');
		const name = u.slice(base.length, q === -1 ? undefined : q);
		if (name === 'r') {
			// the worker's fetch() (src/sw/transport.js), which names the page's
			// headers in x-dy: no navigation, form or element can send that
			if (req.headers['x-dy'] === undefined || req.headers['sec-fetch-mode'] === 'navigate') {
				fail(res, 403, 'not a relay request');
				return true;
			}
			const params = new URLSearchParams(q === -1 ? '' : u.slice(q + 1));
			relay(req, res, params.get('u'));
			return true;
		}
		if (name === 'wt' && req.method === 'POST') {
			// (x-dy, as for the relay: no form or element can send it)
			if (req.headers['x-dy'] === undefined) fail(res, 403, 'not a relay request');
			else takeTicket(req, res);
			return true;
		}
		if (name === 'rtc' && req.method === 'GET') {
			// the ICE servers a proxied page's WebRTC is held to: this machine's TURN, with short-lived credentials
			let host = 'localhost';
			try {
				host = new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, '');
			} catch {}
			turn().then((t) => {
				res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
				res.end(JSON.stringify({ iceServers: t ? [t.credentials(host)] : [] }));
			});
			return true;
		}
		if (u.startsWith(prefix)) {
			// a proxied URL the service worker did not answer: a document
			// opened before the worker was installed, or a request from a
			// context it does not control (about:blank, srcdoc, blob:)
			// (<object> and <embed> never reach a service worker: a page that
			// registers one and reloads would reload for ever)
			const embedded = req.headers['sec-fetch-dest'] === 'object' || req.headers['sec-fetch-dest'] === 'embed';
			if (req.headers['sec-fetch-mode'] === 'navigate' && !embedded) {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
				// (a registration already there carries the host page's options in
				// its URL, `sw.js?conduit=1`: registering a bare one would replace it)
				const scope = JSON.stringify(prefix);
				res.end(
					`<!doctype html><meta charset="utf-8"><title>Loading…</title><script>navigator.serviceWorker.getRegistration(${scope}).then(r=>r&&r.scope===new URL(${scope},location.href).href||navigator.serviceWorker.register(${JSON.stringify(`${base}sw.js`)},{scope:${scope}})).then(()=>navigator.serviceWorker.ready).then(()=>location.reload())</script>`,
				);
				return true;
			}
			let real = null;
			let codec = null;
			for (const c of ['plain', 'xor']) if ((real = codecFor((codec = c)).decode(u)) !== null) break;
			if (real === null) {
				res.writeHead(404).end();
				return true;
			}
			relay(req, res, real, codec, embedded);
			return true;
		}
		if (req.method === 'GET' || req.method === 'HEAD') return serveFile(req, res, name, q !== -1 && u.includes('v=', q));
		return false;
	}

	/** handle an upgrade under base; returns false when it is not ours */
	function upgrade(req, socket, head) {
		const u = req.url;
		if (u === `${base}m` || u.startsWith(`${base}m?`)) {
			const ws = acceptWebSocket(req, socket);
			if (ws) serveMux(ws, (meta, body, out) => muxStart(req, meta, body, out));
			return true;
		}
		// (libcurl.js wants a Wisp URL that ends in a slash)
		if (u === `${base}c` || u === `${base}c/` || u.startsWith(`${base}c?`)) {
			const ws = acceptWebSocket(req, socket, ['wisp-v2', 'wisp-v1']);
			if (ws) serveWisp(ws, { lookup, filter: opts.filter, allowPrivate, timeout, isPrivate });
			return true;
		}
		if (!u.startsWith(`${base}w?`)) return false;
		wsUpgrade(req, socket, head, new URLSearchParams(u.slice(base.length + 2)));
		return true;
	}

	return {
		base,
		handle,
		upgrade,
		middleware(req, res, next) {
			if (!handle(req, res)) next();
		},
		close() {
			closed = true;
			turnStart?.then((t) => t?.close());
			http.destroy();
			https.destroy();
		},
	};
}

export default dynamo;
