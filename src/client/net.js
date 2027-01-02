// Networking: what fetch/XHR responses say about their URL, WebSockets (the
// one request kind a service worker never sees), workers, popups, WebRTC.
import { KEY, accessor, construct, method, domException, replace } from './core.js';
import { PARTITION } from './storage.js';
import { site } from '../shared/cookie.js';

/**
 * navigator.serviceWorker without service workers: registering answers with a
 * registration whose worker is active and takes messages, and which has no push
 * subscription, no syncs and no background fetches. Its objects are real
 * EventTargets wearing the native prototypes, whose members answer for them.
 */
function installServiceWorker(env, NavP, handlerAttrs) {
	const { win, h } = env;
	const resolve = (v) => win.Promise.resolve(v);
	const refuse = (name, message) => win.Promise.reject(domException(win, message, name));
	const done = () => resolve();
	const none = () => resolve([]);

	const states = new win.WeakMap(); // stand-in -> its state
	const fake = (Iface, state) => {
		const o = new win.EventTarget();
		Object.setPrototypeOf(o, Iface.prototype);
		state.handlers = {};
		states.set(o, state);
		return o;
	};
	const handlersOf = (o) => states.get(o)?.handlers;
	const getters = (P, names) => {
		for (const p of names)
			accessor(h, P, p, function (g) {
				const s = states.get(this);
				return s ? s[p] : g.call(this);
			});
	};
	const methods = (P, table) => {
		for (const name in table)
			method(h, P, name, function (n, ...a) {
				const s = states.get(this);
				return s ? table[name].call(this, s, ...a) : n.apply(this, a);
			});
	};

	const regs = new Map(); // scope -> registration
	const match = (url) => {
		let best = '';
		for (const scope of regs.keys()) if (scope.length > best.length && url.startsWith(scope)) best = scope;
		return regs.get(best);
	};
	// resolves with the first registration whose scope covers the document
	let settle;
	const ready = new win.Promise((r) => (settle = r));
	const sameOrigin = (url) => {
		if (url.origin !== env.origin()) throw domException(win, "Failed to register a ServiceWorker: The origin of the provided scriptURL does not match the current origin.", 'SecurityError');
		return url;
	};

	// the registration's managers: each one's interface, where the engine has it
	const managers = [
		['navigationPreload', 'NavigationPreloadManager', { enable: done, disable: done, setHeaderValue: done, getState: () => resolve({ enabled: false, headerValue: 'true' }) }],
		['pushManager', 'PushManager', { getSubscription: () => resolve(null), permissionState: () => resolve('denied'), subscribe: () => refuse('NotAllowedError', 'Registration failed - permission denied') }],
		['sync', 'SyncManager', { register: done, getTags: none }],
		['periodicSync', 'PeriodicSyncManager', { register: () => refuse('NotAllowedError', 'Permission denied.'), unregister: done, getTags: none }],
		['backgroundFetch', 'BackgroundFetchManager', { fetch: () => refuse('NotAllowedError', 'Permission denied.'), get: done, getIds: none }],
		['paymentManager', 'PaymentManager', { enableDelegations: done }],
		['cookies', 'CookieStoreManager', { subscribe: done, unsubscribe: done, getSubscriptions: none }],
		['index', 'ContentIndex', { add: done, delete: done, getAll: none }],
	].filter(([, iface]) => win[iface]);
	for (const [, iface, table] of managers) methods(win[iface].prototype, table);
	const registration = (scope, updateViaCache) => {
		const state = { scope, updateViaCache, installing: null, waiting: null, active: null };
		for (const [prop, iface] of managers) states.set((state[prop] = Object.create(win[iface].prototype)), {});
		return fake(win.ServiceWorkerRegistration, state);
	};

	const SW = win.ServiceWorker.prototype;
	getters(SW, ['scriptURL', 'state']);
	handlerAttrs(SW, ['statechange', 'error'], handlersOf);
	methods(SW, { postMessage: () => {} });

	const RP = win.ServiceWorkerRegistration.prototype;
	getters(RP, ['scope', 'updateViaCache', 'installing', 'waiting', 'active', ...managers.map(([prop]) => prop)]);
	handlerAttrs(RP, ['updatefound'], handlersOf);
	methods(RP, {
		update() {
			return resolve(this);
		},
		unregister(s) {
			return resolve(regs.get(s.scope) === this && regs.delete(s.scope));
		},
		showNotification: () =>
			win.Notification?.permission === 'granted'
				? resolve()
				: win.Promise.reject(new win.TypeError("Failed to execute 'showNotification' on 'ServiceWorkerRegistration': No notification permission has been granted for this origin.")),
		getNotifications: none,
	});

	const CP = win.ServiceWorkerContainer.prototype;
	const container = fake(win.ServiceWorkerContainer, { controller: null, ready });
	getters(CP, ['controller', 'ready']);
	handlerAttrs(CP, ['controllerchange', 'message', 'messageerror'], handlersOf);
	methods(CP, {
		register: (_, url, options) =>
			// (the executor's throws reject)
			new win.Promise((settled) => {
				const script = sameOrigin(new URL(`${url}`, env.baseHref()));
				const scope = sameOrigin(options?.scope === undefined ? new URL('./', script) : new URL(`${options.scope}`, env.baseHref())).href;
				let r = regs.get(scope);
				if (!r) regs.set(scope, (r = registration(scope, options?.updateViaCache ?? 'imports')));
				const state = states.get(r);
				if (state.active?.scriptURL !== script.href) state.active = fake(win.ServiceWorker, { scriptURL: script.href, state: 'activated' });
				if (env.href().startsWith(scope)) settle(r);
				settled(r);
			}),
		getRegistration: (_, url) => new win.Promise((settled) => settled(match(sameOrigin(new URL(url === undefined ? env.href() : `${url}`, env.baseHref())).href))),
		getRegistrations: () => resolve([...regs.values()]),
		startMessages: () => {},
	});

	const nSW = Object.getOwnPropertyDescriptor(NavP, 'serviceWorker').get;
	Object.defineProperty(NavP, 'serviceWorker', {
		get: h.disguise(function () {
			// another realm's navigator gets the stand-in too, never the real
			// container: the native getter only refuses what is no Navigator
			if (this !== win.navigator) nSW.call(this);
			return container;
		}, nSW),
		enumerable: true,
		configurable: true,
	});
}

export function installNet(env) {
	const { win, h, codec, rw } = env;
	const unwrap = env.unwrap;
	// natives, before any of them is hooked
	const NativeBC = win.BroadcastChannel;
	const nativeCrypto = win.crypto;
	const randomUUID = nativeCrypto?.randomUUID;
	// a Request's URL as the browser has it, before the getter below unwraps it
	const nReqUrl = win.Request && Object.getOwnPropertyDescriptor(win.Request.prototype, 'url').get;

	for (const [iface, prop] of [
		['Request', 'url'],
		['XMLHttpRequest', 'responseURL'],
		['EventSource', 'url'],
	]) {
		const P = win[iface]?.prototype;
		if (P) accessor(h, P, prop, function (g) {
			return unwrap(g.call(this));
		});
	}
	if (win.Response)
		accessor(h, win.Response.prototype, 'url', function (g) {
			const v = unwrap(g.call(this));
			return env.blobOut ? env.blobOut(v) : v;
		});
	if (win.Request) {
		accessor(h, win.Request.prototype, 'referrer', function (g) {
			return unwrap(g.call(this));
		});
	}

	// Requests leave in proxy form whoever answers them: the relay in a realm
	// no worker controls, the service worker anywhere else. In real form a
	// request names its real host to the browser before the worker sees it, and
	// whatever filters by host there (a content blocker, tracking protection)
	// drops it: PerimeterX's collectors, and so its captcha, never got through.
	{
		const nFetch = win.fetch;
		// A Request for another URL. `new Request(url, request)` reads the
		// request as a RequestInit, whose body is not the request's stream: the
		// body is lost (a POST arrives empty) or rejected. The body is read out
		// instead, which also marks the original used, as fetch(request) does.
		const retarget = (req, to) => {
			const m = req.method;
			const init = {
				method: m,
				headers: req.headers,
				mode: req.mode,
				credentials: req.credentials,
				cache: req.cache,
				redirect: req.redirect,
				referrerPolicy: req.referrerPolicy,
				integrity: req.integrity,
				keepalive: req.keepalive,
				signal: req.signal,
			};
			if (m === 'GET' || m === 'HEAD' || req.body === null) return new win.Request(to, init);
			return req.arrayBuffer().then((body) => new win.Request(to, { ...init, body }));
		};
		// Firefox sends fetch(x, { keepalive: true }) past the service worker,
		// to the server as it is: no cookies, none of the page's headers, and
		// only a subresource's response headers. A request made with keepalive
		// goes through the worker, so that is what is fetched.
		const send = (self, input, init) => {
			if (!init?.keepalive || !win.Request) return nFetch.call(self, input, init);
			let req;
			try {
				req = new win.Request(input, init);
			} catch (e) {
				return win.Promise.reject(e);
			}
			return nFetch.call(self, req);
		};
		replace(win, 'fetch', h.disguise(
			function fetch(input, init) {
				if (win.Request && input instanceof win.Request) {
					const was = nReqUrl.call(input);
					const to = env.sub(was);
					if (to === was) return send(this, input, init);
					const req = retarget(input, to);
					return req instanceof win.Request ? send(this, req, init) : req.then((r) => send(this, r, init));
				}
				return send(this, typeof input === 'string' || input instanceof win.URL ? env.sub(input) : input, init);
			},
			nFetch,
		));
		if (win.XMLHttpRequest)
			method(h, win.XMLHttpRequest.prototype, 'open', function (n, m, url, ...rest) {
				return n.call(this, m, env.sub(url), ...rest);
			});
		if (win.EventSource) {
			const NE = win.EventSource;
			construct(h, win, 'EventSource', ([url, o], nt) => Reflect.construct(NE, [env.sub(url), o], nt));
		}
	}

	// Response.type as the page's origin would see it: the worker's answers
	// are all same-origin to the browser
	if (win.fetch && win.Response) {
		const corsSet = new WeakSet();
		const opaqueSet = new WeakSet();
		const nFetch2 = win.fetch;
		const RP = win.Request?.prototype;
		const reqUrl = RP && Object.getOwnPropertyDescriptor(RP, 'url').get;
		const reqMode = RP && Object.getOwnPropertyDescriptor(RP, 'mode').get;
		const resUrl = Object.getOwnPropertyDescriptor(win.Response.prototype, 'url').get;
		const crossOrigin = (u) => {
			try {
				const o = new URL(env.unwrap(u), env.baseHref()).origin;
				return o !== env.origin() && /^https?:/.test(o);
			} catch {
				return false;
			}
		};
		replace(win, 'fetch', h.disguise(
			function fetch(input, init) {
				let mode = init?.mode;
				let url = input;
				if (RP && input instanceof win.Request) {
					url = reqUrl.call(input);
					mode ??= reqMode.call(input);
				}
				mode ??= 'cors';
				const p = nFetch2.call(this, input, init);
				if (mode === 'no-cors') {
					if (!crossOrigin(String(url))) return p;
					return p.then(() => {
						const e = win.Response.error();
						opaqueSet.add(e);
						return e;
					});
				}
				if (mode !== 'cors') return p;
				return p.then((r) => {
					if (crossOrigin(resUrl.call(r) || String(url))) corsSet.add(r);
					return r;
				});
			},
			nFetch2,
		));
		accessor(h, win.Response.prototype, 'type', function (g) {
			if (opaqueSet.has(this)) return 'opaque';
			if (corsSet.has(this)) return 'cors';
			return g.call(this);
		});
	}

	// on<type> attributes of objects that only wear a native prototype (conduit
	// sockets, the service worker stand-ins): the native ones refuse them
	const handlerAttrs = (proto, types, handlersOf) => {
		for (const type of types)
			accessor(
				h,
				proto,
				`on${type}`,
				function (g) {
					const handlers = handlersOf(this);
					return handlers ? (handlers[type]?.fn ?? null) : g.call(this);
				},
				function (set, v) {
					const handlers = handlersOf(this);
					if (!handlers) return set.call(this, v);
					let slot = handlers[type];
					if (!slot) {
						slot = handlers[type] = { fn: null };
						this.addEventListener(type, (e) => slot.fn?.call(this, e));
					}
					slot.fn = typeof v === 'function' ? v : null;
				},
			);
	};

	// --- a WebSocket's cookies -------------------------------------------------
	// They go on its handshake where no page script can read them, HttpOnly
	// ones among them: in the server (a relayed socket) or the SharedWorker (a
	// conduit one). All a realm does is tell the service worker of the socket
	// under a ticket, which the handshake waits for; whose it is, the worker
	// reads off who told it
	/** '' where the socket gets no cookies: an opaque origin, no way to the worker */
	const ticket = (url, o, conduit) => {
		if (o === 'null' || !randomUUID) return '';
		const t = randomUUID.call(nativeCrypto);
		// (x: framed by another site, only SameSite=None cookies go; env.partition is storage.js's)
		return env.send({ dy: 'ws', url, o, x: !!env.partition?.().endsWith('!'), t, c: conduit }) ? t : '';
	};

	// --- WebSocket: to the relay, which splices the socket to the real server --
	const NWS = win.WebSocket;
	if (NWS) {
		const urls = new WeakMap();
		const wsBase = `${env.nativeOrigin.replace(/^http/, 'ws')}${env.base}w?`;
		const directList = String(env.cfg?.d ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
		const direct = (host) => {
			if (!directList.length) return false;
			host = host.toLowerCase();
			return directList.some((d) => (d.startsWith('*.') ? host.endsWith(d.slice(1)) : host === d));
		};
		construct(h, win, 'WebSocket', ([url, protocols], nt) => {
			let u;
			// what a WebSocket does not take, the native one refuses in its own words
			try {
				u = new URL(String(url), env.baseHref());
			} catch {
				return Reflect.construct(NWS, [String(url)], nt);
			}
			if (u.protocol === 'http:') u.protocol = 'ws:';
			else if (u.protocol === 'https:') u.protocol = 'wss:';
			if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || u.hash) return Reflect.construct(NWS, [u.href], nt);
			// a host set up for direct WebSockets: the browser connects itself
			// (its own TLS, the proxy's origin as Origin, no relay in between)
			if (direct(u.hostname)) {
				const ws = protocols === undefined ? Reflect.construct(NWS, [u.href], nt) : Reflect.construct(NWS, [u.href, protocols], nt);
				urls.set(ws, u.href);
				return ws;
			}
			if (env.conduit) return conduitSocket(nt.prototype, u, protocols);
			const o = env.origin();
			const q = new URLSearchParams({ u: u.href, o });
			const t = ticket(u.href, o);
			if (t) q.set('t', t);
			const ws = protocols === undefined ? Reflect.construct(NWS, [wsBase + q], nt) : Reflect.construct(NWS, [wsBase + q, protocols], nt);
			urls.set(ws, u.href);
			return ws;
		});
		accessor(h, NWS.prototype, 'url', function (g) {
			return urls.get(this) ?? g.call(this);
		});
		env.wsUrl = (ws) => urls.get(ws);

		// A conduit socket is an EventTarget wearing WebSocket.prototype, whose
		// members answer for it: instanceof, the prototype chain and the absence
		// of own properties are a WebSocket's.
		const sockets = new WeakMap(); // socket -> state
		// Conduit's sockets live in the SharedWorker, which outlives this
		// document: it has to close them as it goes, as the browser would.
		// (Into the back/forward cache they go with it.)
		const open = new Set(); // the states whose wire is not closed yet
		if (env.conduit)
			win.addEventListener('pagehide', (e) => {
				if (e.persisted) return;
				for (const s of open) s.wire.close(1001, '');
				open.clear();
			});
		const conduitSocket = (prototype, u, protocols) => {
			const list = protocols === undefined ? [] : (Array.isArray(protocols) ? protocols : [protocols]).map(String);
			// (throws: an invalid or repeated subprotocol)
			if (list.some((p, i) => !/^[!#$%&'*+\-.^_`|~\dA-Za-z]+$/.test(p) || list.indexOf(p) !== i)) new NWS('wss://cross.invalid/', list);
			const ws = new win.EventTarget();
			Object.setPrototypeOf(ws, prototype);
			const s = { url: u.href, state: 0, binaryType: 'blob', protocol: '', handlers: {}, tail: null, wire: null };
			sockets.set(ws, s);
			urls.set(ws, u.href);
			const o = env.origin();
			const headers = { 'User-Agent': win.navigator.userAgent, Origin: o };
			s.wire = env.conduit.open(u.href, list, headers, ticket(u.href, o, true), ({ event, data, code, reason, protocol }) => {
				if (event === 'open') {
					if (s.state !== 0) return;
					s.state = 1;
					// libcurl.js does not report the server's pick: the first, then
					s.protocol = protocol ?? list[0] ?? '';
					ws.dispatchEvent(new win.Event('open'));
				} else if (event === 'message') {
					if (s.state !== 1) return;
					if (typeof data !== 'string' && s.binaryType === 'blob') data = new win.Blob([data]);
					ws.dispatchEvent(new win.MessageEvent('message', { data, origin: u.origin }));
				} else if (event === 'error') {
					ws.dispatchEvent(new win.Event('error'));
				} else if (event === 'close') {
					open.delete(s);
					s.state = 3;
					ws.dispatchEvent(new win.CloseEvent('close', { code, reason, wasClean: code !== 1006 }));
				}
			});
			open.add(s);
			return ws;
		};
		for (const [prop, read] of [
			['readyState', (s) => s.state],
			['protocol', (s) => s.protocol],
			['extensions', () => ''],
			['bufferedAmount', () => 0],
		])
			accessor(h, NWS.prototype, prop, function (g) {
				const s = sockets.get(this);
				return s ? read(s) : g.call(this);
			});
		accessor(
			h,
			NWS.prototype,
			'binaryType',
			function (g) {
				const s = sockets.get(this);
				return s ? s.binaryType : g.call(this);
			},
			function (set, v) {
				const s = sockets.get(this);
				if (!s) set.call(this, v);
				else if (v === 'blob' || v === 'arraybuffer') s.binaryType = v;
			},
		);
		handlerAttrs(NWS.prototype, ['open', 'error', 'close', 'message'], (ws) => sockets.get(ws)?.handlers);
		method(h, NWS.prototype, 'send', function (native, data) {
			const s = sockets.get(this);
			if (!s) return native.call(this, data);
			if (s.state === 0) throw domException(win, "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
			if (s.state !== 1) return;
			// what Epoxy takes: a string or an ArrayBuffer of its own
			let wire = data;
			if (data instanceof win.Blob) wire = data.arrayBuffer();
			else if (ArrayBuffer.isView(data)) wire = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
			else if (data instanceof win.ArrayBuffer) wire = data.slice(0);
			else wire = String(data);
			// once a Blob is being read, later frames wait behind it
			if (!s.tail && !(wire instanceof win.Promise)) return s.wire.send(wire);
			const sent = (s.tail = (s.tail ?? win.Promise.resolve())
				.then(() => wire)
				.then((w) => {
					s.wire.send(w);
					if (s.tail === sent) s.tail = null;
				}));
		});
		method(h, NWS.prototype, 'close', function (native, ...args) {
			const s = sockets.get(this);
			if (!s) return native.call(this, ...args);
			const [code, reason] = args;
			if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999))
				throw domException(win, `Failed to execute 'close' on 'WebSocket': The code must be either 1000, or between 3000 and 4999. ${code} is neither.`, 'InvalidAccessError');
			if (s.state >= 2) return;
			s.state = 2;
			const end = () => s.wire.close(code, reason);
			if (s.tail) s.tail.then(end);
			else end();
		});
	}

	// --- workers ------------------------------------------------------------------
	// (a blob with no type is taken for XML, and the failure logged)
	const syncText = (url) => env.get(url, 'text/plain;charset=utf-8').text;
	const workerUrl = (url, kind) => {
		const s = env.blobIn(String(url));
		let u;
		try {
			u = new URL(s, env.baseHref());
		} catch {
			return s; // the native constructor refuses it
		}
		if (u.protocol === 'blob:' || u.protocol === 'data:') {
			// code the service worker never sees: wrap it here
			const code = syncText(u.href);
			const cfg = { ...env.cfg, u: env.blobOut(u.href), w: 1, c: '', o: u.protocol === 'data:' ? 'null' : env.origin(), base: env.baseHref() };
			const runtime = syncText(env.cfg.s ?? `${env.nativeOrigin}${env.base}client.js`);
			// rl: the lines the runtime takes, to tell its frames from the code's
			cfg.rl = runtime.split('\n').length;
			const blob = new win.Blob([`self.$dy$cfg=${JSON.stringify(cfg)};${runtime}\n${rw.js(code)}`], { type: 'text/javascript' });
			const made = env.blobIn(win.URL.createObjectURL(blob));
			// (the service worker does not control it: what it has to say, of
			// its sockets, goes through here)
			if (NativeBC) new NativeBC(`dynamo-send:${made}`).onmessage = ({ data }) => env.peer.send(data);
			// all the service worker sees of what this worker fetches is that
			// URL: whose it is (a page's worker starting one can not say). Its
			// referrer is the origin in Gecko, nothing in Chrome
			env.swc?.postMessage({ dy: 'worker', blob: made, url: env.gecko && cfg.o !== 'null' ? `${cfg.o}/` : '', origin: cfg.o });
			return made;
		}
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return s;
		if (u.origin !== env.origin()) {
			// Gecko throws nothing here: the worker fails to load, with an error event
			if (env.gecko) return codec.encode(new URL('https://cross.invalid/'));
			throw domException(win, `Failed to construct '${kind}': Script at '${u.href}' cannot be accessed from origin '${env.origin()}'.`, 'SecurityError');
		}
		return codec.encode(u);
	};
	// a partitioned document's workers are partitioned as it is: their name
	// tells them how (storage.js takes it back off)
	const named = (kind, opts, part) => {
		const o = kind === 'SharedWorker' && opts !== undefined && typeof opts !== 'object' && typeof opts !== 'function' ? { name: `${opts}` } : opts;
		// (what is no dictionary: the native refuses it)
		if (o !== undefined && typeof o !== 'object' && typeof o !== 'function') return o;
		return { ...o, name: `${o?.name ?? ''}${PARTITION}${part}` };
	};
	for (const kind of ['Worker', 'SharedWorker']) {
		const NW = win[kind];
		if (!NW) continue;
		construct(h, win, kind, ([url, opts], nt) => {
			const args = [workerUrl(url, kind)];
			const part = env.partition();
			if (part) args.push(named(kind, opts, part));
			else if (opts !== undefined) args.push(opts);
			return Reflect.construct(NW, args, nt);
		});
	}
	if (!env.isWindow && win.importScripts) {
		const nImport = win.importScripts;
		replace(win, 'importScripts', h.disguise(function importScripts(...urls) {
			return nImport.apply(this, urls.map((u) => {
				try {
					// (a blob: one loads unseen by the worker: a rewritten copy)
					const r = new URL(env.blobIn(String(u)), env.href());
					if (r.protocol === 'blob:') return env.blobScript(r.href);
					return r.protocol === 'http:' || r.protocol === 'https:' ? codec.encode(r) : u;
				} catch {
					return u;
				}
			}));
		}, nImport));
	}

	// --- service workers: never the real one --------------------------------------
	const nav = win.navigator;
	const NavP = Object.getPrototypeOf(nav);
	// a secure context: a potentially trustworthy URL (about:, data: and
	// blob: ones take after what made them) in a frame whose ancestors are
	// all secure contexts too
	const trustworthy = (href) => {
		try {
			const u = new URL(href);
			if (u.protocol === 'about:' || u.protocol === 'data:') return true;
			if (u.protocol === 'blob:') return trustworthy(u.pathname);
			const host = u.hostname;
			return u.protocol === 'https:' || u.protocol === 'wss:' || host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
		} catch {
			return true;
		}
	};
	const secure = (() => {
		if (!trustworthy(env.href())) return false;
		try {
			if (env.isTop()) return true;
			const pe = env.realParent()[KEY];
			return pe ? pe.secure !== false : true;
		} catch {
			return true;
		}
	})();
	env.secure = secure;
	if (Object.getOwnPropertyDescriptor(NavP, 'serviceWorker')) {
		if (!secure || env.origin() === 'null') delete NavP.serviceWorker;
		else installServiceWorker(env, NavP, handlerAttrs);
	}
	if (!secure) {
		try {
			Object.defineProperty(win, 'isSecureContext', { value: false, configurable: true, enumerable: true, writable: false });
			for (const k of ['caches', 'cookieStore', 'sharedStorage']) delete win[k];
			if (win.crypto) {
				try {
					delete Object.getPrototypeOf(win.crypto).subtle;
				} catch {}
			}
		} catch {}
	}

	// --- WebRTC: nothing leaves the browser except through the operator's relay ---
	// Peer-to-peer media cannot cross a web proxy, and ICE would tell every
	// STUN/TURN server the page names (and the peer) the user's own addresses.
	// Every connection is therefore forced to relay-only through the proxy's
	// own TURN server (server/turn.js, asked for its short-lived credentials
	// the first time a page makes a connection), or the servers the operator
	// configured (cfg.rt.iceServers). With neither, ICE has nothing to gather
	// and the call fails. The page's own servers and policy are never used,
	// only kept to be read back by getConfiguration(). Unless the operator
	// asked for `direct` (cfg.rt.direct): then the connection is the page's own,
	// made from the user's machine, whose addresses its servers and its peer
	// see; a page that names no servers gets Google's public STUN. The native constructor
	// must not stay reachable: not through .constructor, not through the
	// prototype chain, not through setConfiguration().
	let builtin = null;
	const rtcServers = () => {
		if (env.cfg?.rt) return env.cfg.rt.iceServers ?? [];
		// an about:blank or srcdoc frame has no origin of its own to ask from
		if (env.parent?.rtcServers) return env.parent.rtcServers();
		if (builtin && Date.now() < builtin.until) return builtin.servers;
		let servers = [];
		let ttl = 60e3;
		try {
			const r = env.get(`${env.nativeOrigin}${env.cfg.b}rtc`);
			if (r.ok) {
				servers = JSON.parse(r.text).iceServers ?? [];
				if (servers.length) ttl = 6 * 3600e3;
			}
		} catch {}
		builtin = { servers, until: Date.now() + ttl };
		return servers;
	};
	env.rtcServers = rtcServers;
	const isObj = (o) => o !== null && (typeof o === 'object' || typeof o === 'function');
	const direct = () => (env.cfg?.rt ? !!env.cfg.rt.direct : (env.parent?.rtcDirect?.() ?? false));
	env.rtcDirect = direct;
	const STUN = [{ urls: 'stun:stun.l.google.com:19302' }];
	const open = (c) => {
		if (c !== undefined && c !== null && !isObj(c)) return c;
		if (c?.iceServers?.length) return c;
		const own = env.cfg?.rt?.iceServers;
		return { ...c, iceServers: own?.length ? own : STUN };
	};
	const fenced = (c) => {
		if (direct()) return open(c);
		return c === undefined || c === null || isObj(c) ? { ...c, iceServers: rtcServers(), iceTransportPolicy: 'relay' } : c;
	};
	const asked = new win.WeakMap();
	const askedOf = (c) => (isObj(c) ? { iceServers: c.iceServers, iceTransportPolicy: c.iceTransportPolicy } : null);
	const urlsOf = (list) => {
		try {
			return [...(list ?? [])].map((s) => {
				const o = { urls: Array.isArray(s.urls) ? [...s.urls] : [s.urls] };
				if (s.username !== undefined) o.username = s.username;
				if (s.credential !== undefined) o.credential = s.credential;
				return o;
			});
		} catch {
			return [];
		}
	};
	const rtcBuilt = new win.Map();
	for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
		const N = win[name];
		if (!N) continue;
		const R = rtcBuilt.get(N);
		if (R) Object.defineProperty(win, name, { value: R, writable: true, configurable: true, enumerable: false });
		else {
			rtcBuilt.set(
				N,
				construct(h, win, name, ([cfg, ...rest], nt) => {
					const pc = Reflect.construct(N, [fenced(cfg), ...rest], nt);
					asked.set(pc, askedOf(cfg));
					return pc;
				}),
			);
			method(h, N.prototype, 'setConfiguration', function (n, ...a) {
				if (a.length === 0) return n.call(this);
				const r = n.call(this, fenced(a[0]));
				asked.set(this, askedOf(a[0]));
				return r;
			});
			method(h, N.prototype, 'getConfiguration', function (n) {
				const c = n.call(this);
				const a = asked.get(this);
				if (a) {
					c.iceServers = urlsOf(a.iceServers);
					c.iceTransportPolicy = a.iceTransportPolicy ?? 'all';
				}
				return c;
			});
		}
	}
	if (win.WebTransport)
		construct(h, win, 'WebTransport', () => {
			throw domException(win, 'WebTransport is not available through this proxy.', 'NotSupportedError');
		});

	if (!env.isWindow) return;

	// --- popups ----------------------------------------------------------------
	const nOpen = win.open;
	win.open = h.disguise(
		function open(url, target, features) {
			let to = url === undefined || url === null ? '' : String(url);
			if (to !== '') {
				const u = env.resolve(to);
				if (u.protocol === 'http:' || u.protocol === 'https:') to = codec.encode(u);
				else if (u.protocol === 'blob:') to = env.blobDocument(u.href);
				else if (u.protocol === 'javascript:') to = `javascript:${rw.js(decodeURIComponent(u.href.slice(11)))}`;
				else to = u.href;
			}
			let t = target === undefined ? '_blank' : String(target);
			if (t === '_top' || t === '_parent') {
				const w = t === '_top' ? env.topWin() : env.parentWin();
				if (w === win || w[KEY]) {
					if (to) w[KEY].navigate(url, false);
					return env.view(w, env);
				}
				t = '_self';
			}
			const w = nOpen.call(this, to, t, features);
			if (w) {
				try {
					env.adopt(w);
				} catch {}
				// site isolation: a window bound for another site is soon another
				// origin's, and has to be the same object then as its messages name
				if (env.cfg.iso && url) {
					const u = env.resolve(String(url));
					if (/^https?:$/.test(u.protocol) && site(u.hostname) !== site(new URL(env.href()).hostname)) return env.crossWindow(w);
				}
				return env.view(w, env);
			}
			return w;
		},
		nOpen,
	);
	if (win.navigator.sendBeacon) {
		method(h, NavP, 'sendBeacon', function (n, url, data) {
			try {
				const u = env.resolve(String(url));
				if (u.protocol === 'http:' || u.protocol === 'https:') return n.call(this, codec.encode(u), data);
			} catch {}
			return n.call(this, url, data);
		});
	}
}
