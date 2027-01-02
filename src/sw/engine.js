// dynamo's engine: what answers every request a proxied page or worker makes.
// It runs in the service worker (index.js), registered from <base>sw.js with
// the scope <base>~/ (no root file needed); with site isolation, one of it per
// site runs in the hub (../hub/index.js).
//
//
//   <prefix><token>/path   a proxied URL: the real one is in it
//   /anything-else          a root-relative URL that escaped: the real origin
//                           is the requesting client's
//   https://other.example   a cross-origin URL: proxied as it is
//
// and only rewrites what has to be rewritten: HTML documents (streamed),
// scripts and stylesheets. Everything else passes through as a stream.
import { CookieJar, site } from '../shared/cookie.js';
import { documentPolicy, mayFrame } from '../shared/csp.js';
import { css, escapeAttr, refresh } from '../shared/html.js';
import { rewriteJs } from '../shared/js.js';
import { createRewriter } from '../shared/rewrite.js';
import { createCodec } from '../shared/url.js';
import { bytesDecoder, charsetOf, encodeBytes, isUtf8, readScript, readStyle } from '../shared/charset.js';
import { createTransport } from './transport.js';
import { createSeal } from './seal.js';
import { createConduitTransport, withFallback } from '../conduit/index.js';
import { conduitConfig } from '../conduit/page.js';
import { originSite } from '../shared/isolation.js';

/**
 * @param {any} sw  the service worker's global, or the hub's stand-in for one
 * @param {{ changed?: () => void, ns: string, BroadcastChannel: any, isolation: null | { apex: string, site: string, prepare(site: string): Promise<string | null>, handover(site: string, url: string, ref: string): void, handed(url: string): string | undefined }, server?: string, conduitPort?: () => Promise<MessagePort | null>, caches?: any, passthrough?: (req: any) => any }} env
 *   `ns`: what this one's stored state is kept under; `server`: the origin dynamo's
 *   server is asked on, where it is not the pages'; `isolation`: with site isolation
 */
export function createEngine(sw, env) {
	// (the hub's is on the proxy's own origin, and speaks for a site on its own)
	const { BroadcastChannel, isolation: iso } = env;
	const swUrl = new URL(sw.location.href);
	const origin = swUrl.origin;
	// where the server is asked
	const server = env.server ?? origin;
	const base = swUrl.pathname.replace(/[^/]*$/, '');
	const prefix = `${base}~/`;
	const opts = Object.fromEntries(swUrl.searchParams);
	const codec = createCodec({ prefix, origin, codec: opts.codec || 'plain' });
	const clientUrl = `${origin}${base}client.js?v=${typeof __CLIENT_VERSION__ === 'string' ? __CLIENT_VERSION__ : Date.now()}`;
	// Two secrets, kept across restarts. `realm`: the name runtimes find each other
	// under (client/core.js), one a page can not guess. `relay`: what the relay's
	// responses vary on, so a page asking the browser's HTTP cache for one (with the
	// Set-Cookie lines it lists) does not get it
	let secrets = { realm: crypto.randomUUID(), relay: crypto.randomUUID() };
	// what is said to the server is sealed; the key pair is kept, or the HTTP
	// cache would know none of the requests of the worker before this one
	const seal = createSeal({
		url: `${server}${base}k`,
		keep: { get: () => read('seal'), put: (pair) => store('seal', pair) },
	});
	const relayTransport = createTransport({
		seal,
		key: () => secrets.relay,
		relay: `${server}${base}r`,
		mux: `${server.replace(/^http/, 'ws')}${base}m`,
		mode: opts.transport || 'auto',
	});
	// ?conduit=1 (or the host's own settings as JSON): TLS in the browser, through
	// the conduit SharedWorker, a port to which some open page hands over
	const conduitCfg = opts.conduit ? conduitConfig(server, base, opts.conduit === '1' ? null : JSON.parse(opts.conduit)) : null;
	let offered = null;
	// the page that gave the port in use
	let holder = null;
	async function conduitPort() {
		const open = () => sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
		const pages = await open();
		if (!pages.length) return null;
		return new Promise((resolve) => {
			const answer = (port, from) => {
				holder = from ?? null;
				clearTimeout(t);
				clearInterval(again);
				offered = null;
				resolve(port);
			};
			const ask = (list) => {
				for (const c of list) c.postMessage({ dy: 'conduit?' });
			};
			const t = setTimeout(answer, 3000, null);
			// (asked again: as one page takes over from another, the one to answer
			// may not be listening yet)
			const again = setInterval(() => open().then(ask), 200);
			offered = answer;
			ask(pages);
		});
	}
	const holderLeft = async () => holder !== null && !(await sw.clients.get(holder));
	const conduit = conduitCfg ? createConduitTransport(env.conduitPort ?? conduitPort, { left: env.conduitPort ? undefined : holderLeft, storage: env.caches }) : null;
	// (fallback: false: the server never gets to read anything, so what conduit
	// cannot load is not loaded)
	const transport = !conduit ? relayTransport : conduitCfg.fallback === false ? conduit : withFallback(conduit, relayTransport);
	// (the key is agreed while the worker installs, not while a page waits)
	if (!conduit) seal.session().catch(() => {});

	// ?rtc=<json>: the operator's TURN servers for WebRTC ({ iceServers })
	let rtc = null;
	try {
		if (opts.rtc) rtc = JSON.parse(opts.rtc);
	} catch {}
	const config = (extra) => ({ p: prefix, b: base, s: clientUrl, k: secrets.realm, x: opts.codec || 'plain', ...(opts.dws ? { d: opts.dws } : {}), ...(conduitCfg ? { conduit: conduitCfg } : {}), ...(rtc ? { rt: rtc } : {}), ...(iso ? { iso: iso.apex } : {}), ...extra });
	const injectFor = (url, extra) => `<script src="${clientUrl}" data-dy="${escapeAttr(JSON.stringify(config({ u: url, ...extra })))}"></script>`;
	// every URL of a document goes through the proxy, subresources too: the
	// browser then never names a real host (a content blocker, tracking
	// protection and the network panel all see the proxy's own)
	// URLs a child frame was pointed at (markup the worker rewrote, or the runtime
	// saying so): their navigations are a frame's, not the page's own, which the
	// request itself can not say, the page itself being a frame of the host's
	const childFrames = new Set();
	const frameKey = (u) => u.split('#', 1)[0];
	const childFrame = (u) => {
		childFrames.add(frameKey(u));
		if (childFrames.size > 512) childFrames.delete(childFrames.values().next().value);
	};
	// (a Map as a bounded cache: the entry longest unwritten goes)
	function remember(map, key, value, max) {
		map.delete(key);
		map.set(key, value);
		if (map.size > max) map.delete(map.keys().next().value);
	}
	const firefox = /\bFirefox\//.test(sw.navigator.userAgent);
	const rw = createRewriter(codec, { inject: injectFor, full: true, frame: childFrame });
	// ?debug=1 on the worker's URL: every refused request says why on the
	// "dynamo-debug" BroadcastChannel
	const debug = opts.debug ? new BroadcastChannel('dynamo-debug') : null;
	const log = [];
	const note = (entry) => {
		if (!debug) return;
		entry.t = new Date().toISOString().slice(11, 23);
		log.push(entry);
		if (log.length > 300) log.shift();
	};
	const fail = (why, url) => {
		debug?.postMessage({ why, url: String(url) });
		note({ fail: why, url: String(url) });
		return Response.error();
	};

	// --- state ------------------------------------------------------------------
	const jar = new CookieJar();
	let saveTimer = 0;
	// pages keep a synchronous mirror (document.cookie can not wait for this
	// worker: Chrome sends synchronous XHR around service workers) of their own
	// site's cookies, the HttpOnly ones left out, sent on a channel of the site's
	const born = Date.now();
	const versions = new Map(); // site -> when its cookies last changed
	const versionOf = (s) => versions.get(s) ?? born;
	/** @param {string} [refused]  a line a page wrote and the jar did not take */
	const publish = (s, refused) => {
		const channel = new BroadcastChannel(`dynamo-cookies:${s}`);
		channel.postMessage({ v: versionOf(s), list: jar.scriptable(s), refused });
		channel.close();
	};
	const dirty = new Set();
	// --- the host page's cookies (`cookies: true`) ----------------------------------
	// A page of the app's own, by its URL: no proxied one, which is under the
	// prefix or (about:, blob:) names no http URL at all
	const hostPage = (c) => !!c.url?.startsWith(`${origin}/`) && !c.url.startsWith(`${origin}${prefix}`);
	const tellHost =
		env.changed ??
		(opts.cookies
			? async () => {
					for (const c of await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })) if (hostPage(c)) c.postMessage({ dy: 'jar-changed' });
				}
			: null);
	/** @param {'list' | 'set' | 'clear'} op */
	async function cookies(op, arg) {
		await ready;
		if (op === 'set') return arg.filter((c) => jar.put(c)).length;
		if (op === 'clear') return jar.clear(arg);
		const now = Date.now();
		return jar.dump().filter((c) => c.expires === null || c.expires > now);
	}
	jar.onchange = (domain) => {
		const s = site(domain);
		versions.set(s, Math.max(Date.now(), versionOf(s) + 1));
		if (!dirty.size)
			queueMicrotask(() => {
				for (const d of dirty) publish(d);
				dirty.clear();
				tellHost?.();
			});
		dirty.add(s);
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => store('cookies', jar.dump()), 50);
	};
	/** clientId -> the real URL of the document this worker served it */
	const served = new Map();
	const originIn = (url) => {
		try {
			return new URL(url).origin;
		} catch {
			return '';
		}
	};
	const siteIn = (url) => {
		try {
			return site(new URL(url).hostname);
		} catch {
			return '';
		}
	};
	/**
	 * a client's origin from what this worker knows of it, whatever it says of
	 * itself; null where that is nothing (an about: or blob: document)
	 */
	function originOf(client) {
		let url = served.get(client.id);
		if (url === undefined) {
			if (client.url?.startsWith(`${origin}${prefix}!/data`)) return 'null';
			url = client.url ? codec.decode(client.url) : null;
		}
		return url && /^https?:/.test(url) ? originIn(url) : null;
	}
	/** the origin a sender speaks for (`known`: originOf it): it may only say it has none */
	const senderOrigin = (known, claimed) => (claimed === 'null' ? 'null' : (known ?? String(claimed)));
	/** clientId -> { url, origin, top } */
	const clientMeta = new Map();
	const preflights = new Map();

	// Real URL, and origin, of a document -> was it the proxied top? Kept across
	// restarts: without it a link clicked in the page is taken for a frame's
	const tops = new Map();
	let topsTimer = 0;
	function noteTop(url, top) {
		if (!/^https?:/.test(url)) return;
		// (by origin too: history.pushState renames a document without a word; an
		// origin seen as a top counts as one)
		const o = new URL(url).origin;
		remember(tops, o, top || tops.get(o) === true, 512);
		remember(tops, frameKey(url), top, 512);
		clearTimeout(topsTimer);
		topsTimer = setTimeout(() => store('tops', [...tops]), 50);
	}
	const isTop = (url) => tops.get(frameKey(url)) ?? tops.get(new URL(url).origin) ?? false;

	// Real URL being navigated to -> { url, origin, top }, as the page starting it
	// said (dy: 'nav'): the request itself can not say where a referrer policy cut
	// the referrer, nor which frame it is for
	const navs = new Map();
	const noteNav = (to, from) => remember(navs, frameKey(to), { ...from, until: Date.now() + 30e3 }, 64);
	function takeNav(to) {
		const n = navs.get(frameKey(to));
		navs.delete(frameKey(to));
		return n && n.until > Date.now() ? n : null;
	}

	// `clientId URL` a redirect is about to ask for -> how many of those requests
	// go without Authorization: it left an origin on the way, which the browser,
	// seeing only the proxy's, does not notice
	const deauthorized = new Map();
	function takeDeauthorized(key) {
		const n = deauthorized.get(key);
		if (n > 1) deauthorized.set(key, n - 1);
		else deauthorized.delete(key);
		return n !== undefined;
	}

	// document URL -> its legacy charset, which its undeclared scripts are in too
	const charsets = new Map();

	function idb() {
		return new Promise((resolve, reject) => {
			const r = indexedDB.open('dynamo', 1);
			r.onupgradeneeded = () => r.result.createObjectStore('kv');
			r.onsuccess = () => resolve(r.result);
			r.onerror = () => reject(r.error);
		});
	}
	let dbp = null;
	const db = () => (dbp ??= idb());
	async function store(key, value) {
		try {
			const d = await db();
			d.transaction('kv', 'readwrite').objectStore('kv').put(value, env.ns + key);
		} catch {}
	}
	async function read(key) {
		try {
			const d = await db();
			return await new Promise((resolve) => {
				const r = d.transaction('kv').objectStore('kv').get(env.ns + key);
				r.onsuccess = () => resolve(r.result);
				r.onerror = () => resolve(null);
			});
		} catch {
			return null;
		}
	}
	const ready = (async () => {
		try {
			const [cookies, seen, kept] = await Promise.all([read('cookies'), read('tops'), read('secrets')]);
			for (const [k, v] of seen || []) tops.set(k, v);
			if (kept) secrets = kept;
			else store('secrets', secrets);
			const onchange = jar.onchange;
			jar.onchange = null;
			jar.load(cookies);
			jar.onchange = onchange;
		} catch {}
	})();

	// A newer worker takes over once this one is idle. A response that never ends
	// (an event stream, a long poll) would keep it waiting, and the host page's
	// `ready` with it: the newer one asks, what is in flight gets a few seconds to
	// finish, and what still is there then is aborted.
	let retired = new AbortController();
	const lifecycle = new BroadcastChannel(`dynamo-lifecycle:${prefix}`);
	lifecycle.onmessage = () => {
		const old = retired;
		retired = new AbortController();
		setTimeout(() => old.abort(), 5000);
	};

	sw.addEventListener('install', () => {
		lifecycle.postMessage('retire');
		sw.skipWaiting();
	});
	sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));

	sw.addEventListener('message', (e) => {
		const d = e.data;
		const from = e.source;
		if (!d || typeof d !== 'object' || !d.dy || !from) return;
		if (d.dy === 'jar') {
			// HttpOnly ones and all: only where asked for, and only to the host page
			if (opts.cookies && e.ports?.[0] && hostPage(from)) e.waitUntil(cookies(d.op, d.arg).then((result) => e.ports[0].postMessage(result)));
			return;
		}
		const known = originOf(from);
		if (d.dy === 'hello' && from.id) {
			let url = String(d.url);
			// its URL as it says (history.pushState renames it), within its origin
			if (known && known !== 'null' && /^https?:/.test(url) && originIn(url) !== known) url = `${known}/`;
			rememberClient(from.id, { url, origin: senderOrigin(known, d.origin), top: !!d.top });
			ready.then(() => noteTop(url, !!d.top));
		} else if (d.dy === 'frame' && typeof d.u === 'string') childFrame(d.u);
		else if (d.dy === 'worker' && typeof d.blob === 'string') {
			const o = senderOrigin(known, d.origin);
			blobWorkers.set(d.blob, { url: d.url && o !== 'null' ? `${o}/` : '', origin: o, top: false });
			if (blobWorkers.size > 256) blobWorkers.delete(blobWorkers.keys().next().value);
		} else if (d.dy === 'conduit' && d.port) {
			if (offered) offered(d.port, from.id);
			else d.port.close();
		} else {
			const done = hear(d, known);
			e.waitUntil?.(done);
		}
	});

	/**
	 * what a realm says that goes by who says it, posted or (client/index.js:
	 * send) requested. `known`: that one's origin, null where it can not be told
	 */
	async function hear(d, known) {
		// a page writes, and is sent, its own site's script cookies only
		const ownSite = () => {
			const s = siteIn(d.url);
			return known === null || (known !== 'null' && siteIn(known) === s) ? s : '';
		};
		if (d.dy === 'cookie' && typeof d.line === 'string') {
			const s = ownSite();
			if (!s) return;
			await ready;
			if (!jar.set(d.line, d.url, { http: false })) publish(s, d.line);
		} else if (d.dy === 'cookies?') {
			const s = ownSite();
			if (!s) return;
			await ready;
			publish(s);
		} else if (d.dy === 'ws') await grantSocket(d, senderOrigin(known, d.o));
		else if (d.dy === 'nav' && typeof d.to === 'string') {
			const o = senderOrigin(known, d.origin);
			noteNav(codec.decode(d.to) ?? d.to, { url: o === d.origin ? d.url : `${o}/`, origin: o, top: !!d.top });
		}
	}

	/** a socket's cookies to the server, sealed; again under its new key if it restarted */
	async function sendGrant(text, again = false) {
		const session = await seal.session();
		const res = await fetch(`${server}${base}wt`, { method: 'POST', headers: { 'x-dy': '1', 'x-dy-s': session.id }, body: await session.seal(new TextEncoder().encode(text)), credentials: 'omit', cache: 'no-store' });
		if (!again && res.headers.get('x-dy-error') === 'key') {
			await seal.forget(session);
			return sendGrant(text, true);
		}
	}

	/**
	 * A page's WebSocket: the cookies of its handshake, HttpOnly ones among them,
	 * are handed to whoever makes it, never to the page. `from` is the origin of
	 * the realm opening it; `x`, that another site frames it; `c`, that conduit
	 * makes it rather than the server
	 */
	async function grantSocket({ url, x, t, c }, from) {
		await ready;
		if (!/^wss?:/.test(url) || typeof t !== 'string') return;
		let cookie = '';
		try {
			const to = new URL(url);
			to.protocol = to.protocol === 'wss:' ? 'https:' : 'http:';
			if (from !== 'null') {
				const sameSite = !x && new URL(from).protocol === to.protocol && siteIn(from) === site(to.hostname);
				cookie = jar.header(to, { sameSite: sameSite ? 'strict' : 'none' });
			}
		} catch {}
		const grant = { url, cookie, origin: from };
		if (c) await conduit?.post({ type: 'ws-grant', ticket: t, ws: grant });
		else await sendGrant(JSON.stringify({ t, ...grant })).catch(() => {});
	}

	// --- routing -----------------------------------------------------------------
	sw.addEventListener('fetch', (e) => {
		const url = e.request.url;
		if (url.startsWith(origin)) {
			if (url.startsWith(`${origin}${prefix}!/`)) return e.respondWith(internal(e));
			if (url.startsWith(origin + base) && !url.startsWith(origin + prefix)) {
				// the relay is this worker's, whose own requests do not come by here:
				// a page asking it would read any site, CORS or not
				if (/^(?:r|wt)(?:\?|$)/.test(url.slice(origin.length + base.length))) e.respondWith(notFound());
				// dynamo's own files come from the network (and the HTTP cache)
				return;
			}
		}
		e.respondWith(route(e));
	});

	async function route(e) {
		const req = e.request;
		const url = req.url;
		await ready;
		let real = null;
		let cl = null;
		if (url.startsWith(codec.full)) {
			real = codec.decode(url);
			if (real === null) {
				// ../ climbed past the origin: the rest is a path on the client's origin
				cl = await clientOf(e);
				if (!cl || cl.origin === 'null') return notFound();
				real = cl.origin + url.slice(codec.full.length - 1);
			}
		} else if (url.startsWith(origin)) {
			cl = await clientOf(e);
			if (!cl) {
				// a page that is not ours
				note({ passthrough: true, url, mode: req.mode, dest: req.destination, clientId: e.clientId || null, resultingClientId: e.resultingClientId || null, referrer: req.referrer });
				return (env.passthrough ?? fetch)(req);
			}
			if (cl.origin === 'null') return fail('opaque client, root-relative', url);
			real = cl.origin + url.slice(origin.length);
		} else {
			cl = await clientOf(e);
			real = url;
			// never the network directly: a client this worker can not place is
			// treated as an opaque origin
			if (!cl && req.mode !== 'navigate') cl = { url: '', origin: 'null', top: false };
			// //host URLs resolve to http: under an http proxy; the page is https,
			// where the browser itself would upgrade them
			if (cl && real.startsWith('http:') && cl.origin.startsWith('https:')) real = `https:${real.slice(5)}`;
		}
		if (cl === null && req.mode !== 'navigate') cl = await clientOf(e);
		if (req.mode === 'navigate' && e.resultingClientId) remember(served, e.resultingClientId, real, 512);
		if ((req.destination === 'worker' || req.destination === 'sharedworker') && e.resultingClientId)
			rememberClient(e.resultingClientId, { url: real, origin: new URL(real).origin, top: false });
		try {
			if (iso && req.mode === 'navigate' && (req.destination === 'iframe' || req.destination === 'frame')) {
				const passed = await gate(req, real);
				if (passed instanceof Response) return passed;
				if (passed !== req) e = { request: passed, clientId: e.clientId, resultingClientId: e.resultingClientId };
			}
			return await proxy(e, real, cl);
		} catch (err) {
			if (req.mode === 'navigate') return errorPage(real, err);
			// (Gecko's stack does not carry the message)
			return fail(`exception: ${err} ${err?.stack ?? ''}`, real);
		}
	}

	// --- site isolation -------------------------------------------------------------
	// A frame of this origin sent here from outside it may be the host page's own
	// (its tab, going from one site to the next) or one another site's page put
	// there. Only the host can tell, and only it can be told: the request is kept,
	// and made when the host says the frame is its own.
	const held = new Map(); // real URL -> { token, until, request, confirmed }

	async function gate(req, real) {
		const key = frameKey(real);
		const kept = held.get(key);
		if (kept?.confirmed && kept.until > Date.now()) {
			held.delete(key);
			return kept.request;
		}
		const from = req.referrer;
		const outside = from
			? !from.startsWith(`${origin}/`) && !from.startsWith(`${iso.apex}/`)
			: !childFrames.has(key) && !navs.has(key) && !req.isReloadNavigation;
		if (!outside) return req;
		const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
		const token = crypto.randomUUID();
		const request = {
			url: req.url,
			method: req.method,
			headers: new Headers(req.headers),
			mode: req.mode,
			destination: req.destination,
			credentials: req.credentials,
			cache: req.cache,
			redirect: req.redirect,
			referrer: from,
			referrerPolicy: req.referrerPolicy,
			isReloadNavigation: req.isReloadNavigation,
			signal: new AbortController().signal,
			arrayBuffer: async () => body,
			// (the host's tab, then)
			confirmed: true,
		};
		remember(held, key, { token, until: Date.now() + 30e3, request, confirmed: false }, 32);
		const js = (v) => JSON.stringify(v).replaceAll('<', '\\u003c');
		return new Response(
			// (to this same URL, by way of another: one with a #fragment would
			// not be asked for again)
			`<!doctype html><meta charset="utf-8"><script>addEventListener('message',e=>{if(e.source!==parent||e.origin!==${js(iso.apex)}||e.data?.dy!=='go')return;const u=location.href;history.replaceState(null,'','?dy-loading');location.replace(u)});parent.postMessage({dy:'confirm',token:${js(token)}},${js(iso.apex)})</script>`,
			{ headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
		);
	}

	/** the host's word that the frame asking with `token` is its own */
	function confirm(token) {
		for (const kept of held.values()) if (kept.token === token) return (kept.confirmed = true);
		return false;
	}

	// workers started from a blob: URL, as their pages described them
	const blobWorkers = new Map();

	// Who a client is has to be known before it asks for anything: in Gecko
	// clients.get() is answered by the client's own thread, so asking about a
	// worker that is inside a synchronous request never comes back
	function rememberClient(id, meta) {
		clientMeta.set(id, meta);
		if (clientMeta.size > 512) clientMeta.delete(clientMeta.keys().next().value);
	}

	/** the proxied client a request comes from: { url, origin, top } */
	async function clientOf(e) {
		const id = e.clientId;
		if (id) {
			const m = clientMeta.get(id);
			if (m) return m;
			const c = await sw.clients.get(id);
			if (c && c.url.startsWith(`${origin}${prefix}!/data`)) {
				const m2 = { url: new URL(c.url).searchParams.get('u') ?? '', origin: 'null', top: false };
				clientMeta.set(id, m2);
				return m2;
			}
			if (c) {
				const r = codec.decode(c.url);
				if (r) {
					const m2 = { url: r, origin: new URL(r).origin, top: isTop(r) };
					rememberClient(id, m2);
					return m2;
				}
			}
		}
		const ref = e.request.referrer;
		if (ref) {
			const r = codec.decode(ref);
			if (r) return { url: r, origin: new URL(r).origin, top: isTop(r) };
		}
		return null;
	}

	// --- the proxy ------------------------------------------------------------------
	const SIMPLE_METHODS = new Set(['GET', 'HEAD', 'POST']);
	// headers that never make a request preflighted: safelisted ones, and the
	// ones only the browser sets
	const SAFE_REQUEST = new Set(['accept', 'accept-language', 'content-language', 'range', 'user-agent', 'accept-encoding', 'accept-charset', 'connection', 'content-length', 'cookie', 'dnt', 'priority', 'upgrade-insecure-requests', 'pragma', 'cache-control', 'x-client-data']);
	const SAFELISTED_CT = /^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(?:;|$)/i;
	const NOT_KEYED = new Set(['referer', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'upgrade-insecure-requests', 'priority']);
	const DROP_RESPONSE = new Set([
		'content-security-policy',
		'content-security-policy-report-only',
		'x-frame-options',
		'cross-origin-opener-policy',
		'cross-origin-embedder-policy',
		'cross-origin-resource-policy',
		'clear-site-data',
		'set-cookie',
		'set-cookie2',
		'content-encoding',
		'transfer-encoding',
		'connection',
		'keep-alive',
		'strict-transport-security',
		'alt-svc',
		'nel',
		'report-to',
		'reporting-endpoints',
		'service-worker-allowed',
		// (its rules would be fetched and followed outside the proxy)
		'speculation-rules',
		'origin-agent-cluster',
		'x-dy-h',
	]);
	// Link relations a browser acts on as a response arrives, with URLs nothing
	// rewrote: a fetch() keeps the rest of the header for its caller (pagination),
	// which from a preload only ever reads it
	const CONNECTS = /^(?:preconnect|dns-prefetch)$/i;
	const LOADS = /^(?:preconnect|dns-prefetch|preload|modulepreload|prefetch|prerender|stylesheet|compression-dictionary)$/i;
	const LINK_VALUE = /<[^>]*>(?:\s*;\s*[^;,=\s]+(?:\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^;,]*))?)*/g;
	function linksWithout(value, acted) {
		const all = value.match(LINK_VALUE) ?? [];
		const kept = all.filter((l) => {
			const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,"]+))/i.exec(l.slice(l.indexOf('>') + 1));
			return !(rel?.[1] ?? rel?.[2] ?? '').split(/\s+/).some((r) => acted.test(r));
		});
		return kept.length === all.length ? value : kept.join(', ');
	}
	const ACCEPT = {
		document: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
		iframe: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
		image: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
		style: 'text/css,*/*;q=0.1',
		script: '*/*',
	};

	const clientHints = (() => {
		const d = sw.navigator.userAgentData;
		if (!d?.brands) return null;
		return [
			['sec-ch-ua', d.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ')],
			['sec-ch-ua-mobile', d.mobile ? '?1' : '?0'],
			['sec-ch-ua-platform', `"${d.platform}"`],
		];
	})();
	const isSecure = (u) => u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1';

	function referrerFor(policy, refUrl, target) {
		if (!refUrl) return '';
		let r;
		try {
			r = new URL(refUrl);
		} catch {
			return '';
		}
		if (r.protocol !== 'http:' && r.protocol !== 'https:') return '';
		r.hash = '';
		r.username = '';
		r.password = '';
		const full = r.href;
		const originOnly = `${r.origin}/`;
		const same = r.origin === target.origin;
		const downgrade = r.protocol === 'https:' && target.protocol !== 'https:';
		switch (policy || 'strict-origin-when-cross-origin') {
			case 'no-referrer':
				return '';
			case 'no-referrer-when-downgrade':
				return downgrade ? '' : full;
			case 'origin':
				return originOnly;
			case 'origin-when-cross-origin':
				return same ? full : originOnly;
			case 'same-origin':
				return same ? full : '';
			case 'strict-origin':
				return downgrade ? '' : originOnly;
			case 'unsafe-url':
				return full;
			default:
				return same ? full : downgrade ? '' : originOnly;
		}
	}

	/**
	 * would the browser, under this request's referrer policy, name no origin on a
	 * request that is not CORS?
	 */
	function hidesOrigin(req, from, target) {
		if (!req.referrer || from === null) return true;
		switch (req.referrerPolicy) {
			case 'no-referrer':
				return true;
			case 'same-origin':
				return from !== target.origin;
			case 'origin':
			case 'origin-when-cross-origin':
			case 'unsafe-url':
				return false;
			default:
				return from.startsWith('https:') && target.protocol !== 'https:';
		}
	}

	/** the real URL the browser computed a referrer from, of a request for `real` */
	function realReferrer(req, cl, real) {
		const ref = req.referrer;
		if (!ref || ref === 'about:client') return cl?.url ?? '';
		// another site's origin: which site is the browser's word. The page there
		// may say which of that site's URLs, and nothing of any other's
		const from = iso && originSite(iso.apex, ref);
		if (from && from !== iso.site) {
			const said = iso.handed(real);
			return said && siteIn(said) === from ? said : `https://${from}/`;
		}
		const r = codec.decode(ref);
		if (r) return r;
		if (ref.startsWith(origin)) {
			// truncated by a policy, or a custom same-origin referrer
			if (ref === `${origin}/` && cl) return cl.url;
			return cl && cl.origin !== 'null' ? cl.origin + ref.slice(origin.length) : '';
		}
		return ''; // the host page: a typed navigation
	}

	async function proxy(e, real, cl) {
		const req = e.request;
		const target = new URL(real);
		const nav = req.mode === 'navigate';
		const dest = req.destination;
		const method = req.method;
		const unsafe = method !== 'GET' && method !== 'HEAD';
		const deauthorize = takeDeauthorized(`${e.clientId} ${frameKey(real)}`);
		// who a navigation is from: its referrer, or, where a policy cut that to
		// nothing or to the proxy's origin, what the page starting it said
		const said = nav ? takeNav(real) : null;
		const source = !req.referrer || req.referrer === `${origin}/` ? said : null;
		const refUrl = source && req.referrer ? source.url : realReferrer(req, cl, real);
		// which frame it is for: that page knows, else a frame some markup pointed
		// there, else the one the referrer is in (none: the host page's own)
		const topNav =
			nav && (req.confirmed || dest === 'document' || (said ? said.top : !childFrames.has(frameKey(real)) && (!refUrl || (cl?.top ?? isTop(refUrl)))));
		const child = nav && !topNav && childFrames.has(frameKey(real));

		// a tab going to another site goes to that site's origin, before anything of
		// it is asked for: this one's cookies and this one's scripts never meet it
		if (iso && topNav && site(target.hostname) !== iso.site) {
			const to = await iso.prepare(site(target.hostname));
			if (!to) throw new Error('This site’s name is too long for an origin of its own.');
			iso.handover(site(target.hostname), target.href, refUrl);
			return new Response(null, { status: 307, headers: { location: to + codec.path(target) } });
		}

		let initiator = cl ? cl.origin : null;
		if (nav) initiator = source ? source.origin : refUrl ? new URL(refUrl).origin : null;
		// (with an origin per site, a navigation that names nobody is not taken to be
		// the visitor's: any other site's page can send one)
		if (iso && nav && !req.referrer && !said && !req.isReloadNavigation) initiator = 'null';
		const sameOrigin = initiator === target.origin;
		const sameSite =
			initiator === null ||
			(initiator !== 'null' &&
				new URL(initiator).protocol === target.protocol &&
				site(new URL(initiator).hostname) === site(target.hostname));
		const fetchSite = initiator === null ? 'none' : sameOrigin ? 'same-origin' : sameSite ? 'same-site' : 'cross-site';

		// CORS: a cross-origin request in cors mode, as the page's origin sees it
		const cors = !nav && req.mode === 'cors' && !sameOrigin && initiator !== null;
		const credentials = req.credentials;
		const sendCookies =
			credentials === 'include' || (credentials === 'same-origin' && (sameOrigin || nav)) || nav;

		// request headers
		const keyed = [];
		const loose = [];
		let hasAccept = false;
		let ct = null;
		const customHeaders = [];
		for (const [k, v] of req.headers) {
			// what the browser added itself describes the proxy, not the page
			if (k === 'origin' || k === 'referer' || k === 'host' || k.startsWith('sec-fetch-')) continue;
			if (k === 'authorization' && deauthorize) continue;
			if (k === 'accept') hasAccept = true;
			if (k === 'content-type') ct = v;
			(NOT_KEYED.has(k) ? loose : keyed).push([k, v]);
			if (k === 'content-type') {
				if (!SAFELISTED_CT.test(v)) customHeaders.push(k);
			} else if (!SAFE_REQUEST.has(k) && !k.startsWith('sec-') && !k.startsWith('proxy-')) customHeaders.push(k);
		}
		if (!hasAccept) keyed.push(['accept', ACCEPT[dest] ?? '*/*']);
		// (an opaque origin's subresources get no cookies; where it navigates is
		// just another cross-site place)
		if (sendCookies && (nav || initiator !== 'null')) {
			const ctx = sameSite ? 'strict' : !topNav ? 'none' : unsafe ? 'lax-post' : 'lax';
			const cookie = jar.header(target, { sameSite: ctx });
			if (cookie) keyed.push(['cookie', cookie]);
		}
		if (unsafe && req.mode !== 'cors' && hidesOrigin(req, initiator, target)) keyed.push(['origin', 'null']);
		else if (initiator !== null && (cors || unsafe)) keyed.push(['origin', initiator]);
		const referer = referrerFor(req.referrerPolicy, refUrl, target);
		if (referer) loose.push(['referer', referer]);
		if (isSecure(target)) {
			loose.push(['sec-fetch-site', fetchSite]);
			loose.push(['sec-fetch-mode', nav ? 'navigate' : req.mode]);
			loose.push(['sec-fetch-dest', dest === '' ? 'empty' : topNav && dest === 'iframe' ? 'document' : dest]);
			// The user's own navigation, not a reload: that is usually a script's (a
			// challenge asks for itself again), which has no user behind it. Chrome
			// says which it is; Firefox gives a reload away by its cache mode
			if (nav && fetchSite === 'none' && !req.isReloadNavigation && req.cache !== 'no-cache') loose.push(['sec-fetch-user', '?1']);
			if (fetchSite === 'cross-site' && sendCookies && !topNav) loose.push(['sec-fetch-storage-access', 'none']);
		}
		if (nav) {
			loose.push(['upgrade-insecure-requests', '1']);
			// (the network stack's own, which a worker never sees)
			loose.push(['priority', !topNav && firefox ? 'u=4' : 'u=0, i']);
		}
		// the low-entropy client hints this browser sends on every secure request;
		// a service worker never sees them on navigations
		if (isSecure(target) && clientHints && !req.headers.has('sec-ch-ua')) for (const h of clientHints) keyed.push(h);

		const body = method === 'GET' || method === 'HEAD' ? undefined : await req.arrayBuffer();
		const signal = AbortSignal.any ? AbortSignal.any([req.signal, retired.signal]) : req.signal;

		// a preflight first, when the page's request needs one
		if (cors && (!SIMPLE_METHODS.has(method) || customHeaders.length)) {
			const ok = await preflight(target, initiator, method, customHeaders, credentials === 'include', req);
			if (!ok) return fail(`preflight refused (${method} ${customHeaders})`, real);
		}

		const res = await transport.request(target.href, {
			method,
			keyed,
			loose,
			body,
			cache: req.cache === 'only-if-cached' ? 'default' : req.cache,
			signal,
		});
		const status = res.status;
		const raw = res.headers;

		// cookies
		const isCorsFail =
			cors && !corsAllowed(raw, initiator, credentials === 'include');
		if (credentials !== 'omit' && !(cors && credentials !== 'include') && (nav || initiator !== 'null')) {
			const ctx = sameSite ? 'strict' : topNav ? 'lax' : 'none';
			for (const [k, v] of raw) if (k.toLowerCase() === 'set-cookie') jar.set(v, target, { sameSiteContext: ctx });
		}

		// redirects
		if (status >= 300 && status < 400 && status !== 304) {
			note({ m: method, url: real, status, location: header(raw, 'location') });
			const loc = header(raw, 'location');
			if (loc !== null) {
				if (cors && isCorsFail) return fail('cors redirect refused', real);
				if (req.redirect === 'error') return fail('redirect: error', real);
				let next;
				try {
					next = new URL(loc, target);
				} catch {
					return fail('bad Location', real);
				}
				if (next.protocol !== 'http:' && next.protocol !== 'https:') return fail('redirect to non-http', real);
				const code = [301, 302, 303, 307, 308].includes(status) ? status : 302;
				// navigations follow in proxy form; subresources that were requested
				// by their real cross-origin URL follow the real one, which the
				// browser hands straight back to this worker
				if (child) childFrame(next.href);
				// the next hop is still the same page's navigation
				if (said) noteNav(next.href, said);
				if (req.redirect === 'follow' && req.headers.has('authorization') && (deauthorize || next.origin !== target.origin)) {
					const key = `${e.clientId} ${frameKey(next.href)}`;
					remember(deauthorized, key, (deauthorized.get(key) ?? 0) + 1, 64);
				}
				const proxiedRequest = req.url.startsWith(origin);
				const to = nav || proxiedRequest ? codec.encode(next) : next.href;
				const rh = { location: to };
				if (cors) {
					rh['access-control-allow-origin'] = origin;
					if (credentials === 'include') rh['access-control-allow-credentials'] = 'true';
				}
				return new Response(null, { status: code, headers: rh });
			}
		}

		note({ m: method, url: real, mode: req.mode, dest, cors, status, initiator, cred: credentials, acao: header(raw, 'access-control-allow-origin') });
		if (isCorsFail && (req.headers.get('accept') ?? '').includes('text/event-stream')) {
			// an EventSource whose CORS check fails is closed, not retried: a
			// response it can not use does that
			return new Response('', { status: 200, headers: { 'content-type': 'text/plain', 'access-control-allow-origin': origin } });
		}
		if (isCorsFail) return fail(`cors refused (origin ${initiator}, acao ${header(raw, 'access-control-allow-origin')}, credentials ${credentials})`, real);

		const statusText = res.statusText;
		const headers = new Headers();
		let contentType = '';
		let refreshHeader = null;
		const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
		// the body arrives decompressed, and its Content-Length counted it compressed
		const decoded = !nullBody && !/^(?:\s*identity)?\s*$/i.test(header(raw, 'content-encoding') ?? '');
		for (let [k, v] of raw) {
			const l = k.toLowerCase();
			if (DROP_RESPONSE.has(l) || (decoded && l === 'content-length')) continue;
			if (l === 'content-type') contentType = v;
			if (l === 'link') {
				v = linksWithout(v, dest === '' ? CONNECTS : LOADS);
				if (!v) continue;
			}
			if (l === 'refresh') {
				refreshHeader = v;
				continue;
			}
			if (cors && (l === 'access-control-allow-origin' || l === 'access-control-allow-credentials')) continue;
			// the runtime needs synchronous XHR (child realms, blob workers,
			// cookies): a document may not take it away (Turnstile's frame does)
			if (l === 'permissions-policy' || l === 'feature-policy' || l === 'document-policy') {
				v = v
					.split(l === 'feature-policy' ? ';' : ',')
					.filter((d) => !/^\s*sync-xhr\b/i.test(d))
					.join(l === 'feature-policy' ? ';' : ',');
				if (!v) continue;
			}
			try {
				headers.append(k, v);
			} catch {}
		}
		if (cors) {
			// dynamo checked CORS against the page's emulated origin; the browser
			// checks again against the proxy's own, and filters exposed headers
			headers.set('access-control-allow-origin', origin);
			if (credentials === 'include') headers.set('access-control-allow-credentials', 'true');
		}
		if (refreshHeader !== null) headers.set('refresh', refresh(refreshHeader, (u) => rw.nav(u, target.href, 'refresh')));
		const init = { status: status < 200 || status > 599 ? 200 : status, statusText, headers };
		if (nullBody) return new Response(null, init);

		const isDoc = nav || dest === 'iframe' || dest === 'frame' || dest === 'document';
		let mime = contentType.split(';')[0].trim().toLowerCase();
		let resBody = res.body;
		if (isDoc && resBody) {
			// what the browser is to take it for is settled here, and said: a
			// document it found to be markup by itself would run as it came
			({ mime, contentType } = documentType(raw));
			if (mime === '') {
				const sniffed = await sniff(resBody);
				resBody = sniffed.body;
				mime = contentType = sniffed.type;
			}
			if (mime === '') headers.delete('content-type');
			else headers.set('content-type', contentType);
		}
		if (isDoc && (mime === 'text/html' || mime === 'application/xhtml+xml')) {
			headers.delete('content-length');
			const { framers, sandbox } = documentPolicy(raw);
			if (sandbox && !sandbox.has('allow-scripts')) {
				// nothing in it runs, the runtime either: as for an SVG. (Who frames
				// it is then only known by who sent the frame there)
				if (!topNav && initiator !== null && !mayFrame(framers, [initiator], target.origin)) throw new Error('The site does not let this page frame it.');
				headers.set('content-security-policy', "script-src 'none'");
				return new Response(htmlStream(resBody, target.href, contentType, { inject: '', xml: mime === 'application/xhtml+xml' }), init);
			}
			const opaque = sandbox !== null && !sandbox.has('allow-same-origin');
			const extra = {
				// (document.referrer: what the browser would send)
				r: referer,
				c: opaque ? '' : jar.header(target, { http: false, sameSite: 'strict' }),
				v: versionOf(site(target.hostname)),
				...(opaque ? { o: 'null' } : {}),
				...(framers ? { fa: framers } : {}),
				t: topNav ? 1 : 0,
				...(mime === 'application/xhtml+xml' ? { xml: true } : {}),
			};
			return new Response(htmlStream(resBody, target.href, contentType, extra), init);
		}
		if (isDoc && resBody) return new Response(stillDocument(resBody, target.href, mime, contentType, headers), init);
		if (dest === 'script' || dest === 'worker' || dest === 'sharedworker') {
			// a module worker's static imports ask as the worker does, but in cors
			// mode: its own script is same-origin
			const worker = dest === 'script' ? null : req.mode === 'cors' ? 'import' : 'entry';
			const js = /javascript|ecmascript/i.test(mime);
			// (an import that is not a script is the browser's to refuse)
			if (status >= 200 && status < 300 && (worker !== 'import' || js)) {
				const buf = await res.arrayBuffer();
				const out = await script(buf, contentType, worker, target.href, refUrl && charsets.get(frameKey(refUrl)));
				if (out !== buf) headers.delete('content-length');
				if (worker && !js) headers.set('content-type', 'text/javascript');
				return new Response(out, init);
			}
		}
		if ((mime === 'text/css' || dest === 'style') && status >= 200 && status < 300) {
			// url() and @import: the same rewrite a <style> gets
			const buf = await res.arrayBuffer();
			const source = readStyle(new Uint8Array(buf), contentType);
			// (attribute selectors on URLs are the document's, not the stylesheet's)
			const doc = cl?.url || refUrl || target.href;
			const out = source.write(css(source.text, (u) => rw.nav(u, target.href, 'sub'), (s) => rw.select(s, doc)));
			if (!out) return new Response(buf, init);
			headers.delete('content-length');
			return new Response(out, init);
		}
		return new Response(resBody, init);
	}

	/**
	 * A document without the runtime, which wants an HTML one: nothing in it runs.
	 * SVG and other XML (any of it may hold an XHTML <script>) has its links and
	 * references rewritten. Sets what `headers` have to say.
	 */
	function stillDocument(body, url, mime, contentType, headers) {
		// (the PDF viewer is not the document's to run)
		if (mime !== 'application/pdf') headers.set('content-security-policy', "script-src 'none'");
		// (each part would come with a type of its own)
		if (mime.startsWith('multipart/')) headers.set('content-type', 'text/plain');
		if (!XML.test(mime)) return body;
		headers.delete('content-length');
		return htmlStream(body, url, contentType, { inject: '', xml: true });
	}
	const XML = /^(?:(?:text|application)\/xml|text\/xsl|.*\+xml)$/;

	/**
	 * the type of a document, as the Fetch standard reads it off Content-Type
	 * (which may be a list, or several: the last that is a type counts) but for its
	 * parameters, of which the charset is kept; '' where the browser would sniff
	 */
	function documentType(raw) {
		let mime = '';
		let contentType = '';
		for (const [k, v] of raw) {
			if (k.toLowerCase() !== 'content-type') continue;
			for (const part of v.match(/(?:"(?:[^"\\]|\\.)*"?|[^,"])+/g) ?? []) {
				const m = /^\s*([\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+)\s*(?:;|$)/.exec(part);
				if (!m || m[1] === '*/*') continue;
				mime = m[1].toLowerCase();
				const charset = charsetOf(part);
				contentType = charset === null ? mime : `${mime}; charset=${charset}`;
			}
		}
		return mime === 'unknown/unknown' || mime === 'application/unknown' ? { mime: '', contentType: '' } : { mime, contentType };
	}

	// the HTML signatures of the MIME sniffing standard, over a body's first
	// bytes; the bytes read are put back in front of the rest
	const HTML_SIGS = /^(?:<!doctype html|<html|<head|<script|<iframe|<h1|<div|<font|<table|<a|<style|<title|<b|<body|<br|<p)[ >]|^<!--/i;
	async function sniff(body) {
		const reader = body.getReader();
		const got = [];
		let size = 0;
		let done = false;
		while (size < 512) {
			const r = await reader.read();
			if (r.done) {
				done = true;
				break;
			}
			got.push(r.value);
			size += r.value.byteLength;
		}
		const head = new Uint8Array(Math.min(size, 512));
		let o = 0;
		for (const c of got) {
			if (o >= head.length) break;
			head.set(c.subarray(0, head.length - o), o);
			o += Math.min(c.byteLength, head.length - o);
		}
		let start = 0;
		if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) start = 3;
		while (start < head.length && (head[start] === 9 || head[start] === 10 || head[start] === 12 || head[start] === 13 || head[start] === 32)) start++;
		const text = String.fromCharCode(...head.subarray(start, start + 16));
		const out = new ReadableStream({
			start(c) {
				for (const g of got) c.enqueue(g);
				if (done) c.close();
			},
			async pull(c) {
				if (done) return;
				const r = await reader.read();
				if (r.done) {
					done = true;
					c.close();
				} else c.enqueue(r.value);
			},
			cancel(why) {
				return reader.cancel(why);
			},
		});
		return { type: HTML_SIGS.test(text) ? 'text/html' : text.startsWith('<?xml') ? 'text/xml' : '', body: out };
	}

	function header(raw, name) {
		for (const [k, v] of raw) if (k.toLowerCase() === name) return v;
		return null;
	}

	function corsAllowed(raw, originValue, withCredentials) {
		const acao = header(raw, 'access-control-allow-origin');
		if (acao === null) return false;
		if (acao.trim() === '*') return !withCredentials;
		if (acao.trim() !== originValue) return false;
		if (withCredentials) return (header(raw, 'access-control-allow-credentials') ?? '').trim() === 'true';
		return true;
	}

	async function preflight(target, originValue, method, headers, withCredentials, req) {
		const list = [...new Set(headers)].sort();
		const key = `${originValue} ${target.href} ${method} ${list.join(',')} ${withCredentials}`;
		const hit = preflights.get(key);
		if (hit && hit > Date.now()) return true;
		const keyed = [
			['origin', originValue],
			['access-control-request-method', method],
			['accept', '*/*'],
		];
		if (list.length) keyed.push(['access-control-request-headers', list.join(',')]);
		const res = await transport.request(target.href, { method: 'OPTIONS', keyed, loose: [], cache: 'no-store', signal: req.signal });
		if (res.status < 200 || res.status > 299) return false;
		const raw = res.headers;
		if (!corsAllowed(raw, originValue, withCredentials)) return false;
		const allowM = (header(raw, 'access-control-allow-methods') ?? '').toUpperCase().split(/\s*,\s*/);
		if (!SIMPLE_METHODS.has(method) && !allowM.includes(method) && !(allowM.includes('*') && !withCredentials)) return false;
		const allowH = (header(raw, 'access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/);
		for (const h of list) if (!allowH.includes(h) && !(allowH.includes('*') && !withCredentials)) return false;
		const age = Math.min(Number(header(raw, 'access-control-max-age') ?? 5) || 5, 7200);
		preflights.set(key, Date.now() + age * 1000);
		if (preflights.size > 1024) preflights.delete(preflights.keys().next().value);
		return true;
	}

	// --- bodies --------------------------------------------------------------------
	// the runtime with its configuration, as the start of a worker's script or as
	// a module of its own. (Already installed by an earlier one, it leaves the
	// configuration where it put it.)
	const bootstrap = async (extra) => `self.$dy$cfg=${JSON.stringify(config({ ...extra, w: 1 }))};${await runtime()}delete self.$dy$cfg;\n`;

	/** @param {'entry' | 'import' | null} worker  a worker's own script, a module it imports, or neither */
	async function script(buf, contentType, worker, url, documentCharset) {
		const source = readScript(new Uint8Array(buf), contentType, documentCharset);
		let out = rw.js(source.text, url);
		if (worker === 'entry') {
			// (behind a 'use strict', which has to stay first. rl: the lines up to
			// the script's own, to tell the runtime's stack frames from its)
			const at = /^(?:\s*(['"])use strict\1;?\s*)?/.exec(out)[0];
			const rl = at.split('\n').length + (await runtime()).split('\n').length - 1;
			out = at + (await bootstrap({ u: url, rl })) + out.slice(at.length);
		} else if (worker === 'import') {
			// imports evaluate first, so each needs the runtime before it: one
			// module, which the realm runs once. Same line, to keep line numbers
			out = `import ${JSON.stringify(`${origin}${prefix}!/rt`)};${out}`;
		} else return source.write(out) ?? buf;
		return source.write(out, true);
	}
	let runtimeText = null;
	async function runtime() {
		if (runtimeText === null) {
			const r = await fetch(server + clientUrl.slice(origin.length));
			runtimeText = `${await r.text()}\n`;
		}
		return runtimeText;
	}

	function htmlStream(body, url, contentType, extra) {
		let rewriter = null;
		let mode = null; // 'utf8' | 'utf-16le' | 'utf-16be' | 'bytes'
		let decoder = null; // of the Unicode modes
		let pending = null; // bytes before the charset is known
		const enc = new TextEncoder();
		const headerCs = charsetOf(contentType);
		const out = (s, ctrl) => {
			if (!s) return;
			ctrl.enqueue(mode === 'utf8' ? enc.encode(s) : mode === 'bytes' ? encodeBytes(s) : encodeUtf16(s, mode === 'utf-16le'));
		};
		const decide = (bytes) => {
			// a UTF-16 byte order mark beats whatever is declared: what goes back
			// stays UTF-16, or the runtime's tag would be garbage inside it
			const mark = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
			let cs = mark ?? headerCs;
			if (cs === null) {
				const head = bytesDecoder.decode(bytes.subarray(0, 1024));
				const m = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(head);
				if (m) cs = m[1].toLowerCase();
				else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) cs = 'utf-8';
			}
			// (a <meta> naming UTF-16 is read as UTF-8: it was found byte for byte)
			if (cs?.startsWith('utf-16') && !mark && headerCs === null) cs = 'utf-8';
			mode = cs !== null && isUtf8(cs) ? 'utf8' : cs === 'utf-16be' ? cs : cs === 'utf-16le' || cs === 'utf-16' ? 'utf-16le' : 'bytes';
			if (mode !== 'bytes') decoder = new TextDecoder(mode === 'utf8' ? 'utf-8' : mode, { ignoreBOM: true });
			else if (cs !== null) remember(charsets, frameKey(url), cs, 64);
			rewriter = rw.document(url, { ...extra, charset: cs ?? undefined });
		};
		const feed = (bytes, ctrl, final) => {
			const s = mode === 'bytes' ? bytesDecoder.decode(bytes) : decoder.decode(bytes, { stream: !final });
			out(rewriter.write(s), ctrl);
		};
		return body.pipeThrough(
			new TransformStream({
				transform(chunk, ctrl) {
					if (mode === null) {
						pending = pending ? concat(pending, chunk) : chunk;
						// a declared charset leaves only the UTF-16 mark to look for, so a
						// small first chunk goes on at once; else a <meta> may be to come
						if (pending.length < (headerCs === null ? 1024 : 2)) return;
						decide(pending);
						const p = pending;
						pending = null;
						feed(p, ctrl, false);
						return;
					}
					feed(chunk, ctrl, false);
				},
				flush(ctrl) {
					if (mode === null) {
						decide(pending ?? new Uint8Array(0));
						if (pending) feed(pending, ctrl, false);
					}
					if (mode !== 'bytes') out(rewriter.write(decoder.decode()), ctrl);
					out(rewriter.end(), ctrl);
				},
			}),
		);
	}
	function encodeUtf16(s, little) {
		const view = new DataView(new ArrayBuffer(s.length * 2));
		for (let i = 0; i < s.length; i++) view.setUint16(i * 2, s.charCodeAt(i), little);
		return new Uint8Array(view.buffer);
	}
	function concat(a, b) {
		const c = new Uint8Array(a.length + b.length);
		c.set(a);
		c.set(b, a.length);
		return c;
	}

	// --- internal routes ---------------------------------------------------------
	async function internal(e) {
		const u = new URL(e.request.url);
		const op = u.pathname.slice(prefix.length + 2);
		const target = u.searchParams.get('u');
		// a blob: worker saying which it is, before it can block on a request of
		// its own (and before anything here waits: that request comes right after)
		if (op === 'worker') {
			const meta = blobWorkers.get(target);
			if (meta && e.clientId) rememberClient(e.clientId, meta);
			return new Response(null, { status: 204 });
		}
		await ready;
		try {
			switch (op) {
				case 'rt': {
					// the runtime as a module, for a module worker's imports. (Its
					// location says where it is; u is for a blob: worker's, which
					// does not. Not for a page's fetch(): the configuration is in it)
					if (!/^(?:shared)?worker$/.test(e.request.destination)) return notFound();
					const cl = await clientOf(e);
					return new Response(await bootstrap({ u: cl?.url ?? '' }), {
						headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
					});
				}
				case 'msg': {
					// what a document or worker this one served says, having no way
					// of posting it (client/index.js: send). Nothing comes back
					const id = e.clientId;
					let known = clientMeta.get(id)?.origin ?? null;
					if (known === null && id) {
						const c = await sw.clients.get(id);
						if (c) known = originOf(c);
					}
					if (known !== null && e.request.method === 'POST') await hear(await e.request.json(), known);
					return new Response(null, { status: 204 });
				}
				case 'log':
					// (for a person to open: it tells of every site)
					if (e.request.mode !== 'navigate' || e.request.destination !== 'document') return notFound();
					return new Response(JSON.stringify(log), { headers: { 'content-type': 'application/json' } });
				case 'data': {
					// a data: document in a frame: served under the proxy, opaque origin
					// (anything else would be fetched past the proxy, from the
					// visitor's own address)
					if (e.request.mode !== 'navigate' || !/^data:/i.test(target ?? '')) return notFound();
					const r = await fetch(target);
					const { mime, contentType: ct } = documentType([['content-type', r.headers.get('content-type') || 'text/html']]);
					if (mime !== 'text/html' && mime !== 'application/xhtml+xml') {
						const headers = new Headers({ 'content-type': ct || 'text/plain' });
						return new Response(stillDocument(r.body, target, mime, ct, headers), { headers });
					}
					return new Response(htmlStream(r.body, target, ct, { o: 'null', c: '' }), {
						headers: { 'content-type': ct },
					});
				}
			}
		} catch (err) {
			return new Response(String(err), { status: 500 });
		}
		return notFound();
	}

	const notFound = () => new Response('not found', { status: 404, statusText: 'Not Found' });

	function errorPage(url, err) {
		const msg = String(err?.message ?? err).replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'));
		const u = String(url).replace(/[<&"]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' })[c]);
		return new Response(
			`<!doctype html><meta charset="utf-8"><title>Can't reach this page</title><style>body{font:15px system-ui;margin:15vh auto;max-width:36em;padding:0 1em;color:#333}code{word-break:break-all}</style><h1>Can't reach this page</h1><p><code>${u}</code></p><p>${msg}</p>`,
			{ status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } },
		);
	}

	return { confirm, cookies };
}
