import { CookieJar, site } from '../shared/cookie.js';
// Storage: every proxied site shares the proxy's real origin, so each
// storage API gets a partition per emulated origin.
import { KEY, accessor, construct, method, domException } from './core.js';

const SEP = '\u0001';
/** in a worker's name, before the partition of the document that started it (net.js) */
export const PARTITION = `${SEP}dy:`;
// the origin private file system: a partition's root is a directory so named
const FS_DIR = '.dynamo~';

export function installStorage(env) {
	const { win, h, codec } = env;
	// Chrome partitions storage by the top-level site and whether any
	// ancestor is cross-site; so does this
	const siteOf = (o) => {
		try {
			const u = new URL(o);
			return `${u.protocol}//${site(u.hostname)}`;
		} catch {
			return o;
		}
	};
	// what a partition adds to its origin: a window reads its ancestors, a
	// worker is told by the document that starts it
	let suffixFor = null;
	let partitioned = env.isWindow ? '' : workerPartition(env);
	let cross = false;
	const suffix = () => {
		if (!env.isWindow) return partitioned;
		const o = env.origin();
		if (suffixFor === o) return partitioned;
		suffixFor = o;
		const own = siteOf(o);
		let topSite = own;
		cross = false;
		let w = win;
		for (let i = 0; i < 64; i++) {
			const e = w[KEY];
			if (!e || e.isTop()) break;
			w = e.realParent();
			const s = siteOf(w[KEY].origin());
			if (s !== own) cross = true;
			topSite = s;
		}
		return (partitioned = topSite === own && !cross ? '' : `^${topSite}${cross ? '!' : ''}`);
	};
	const pfx = () => env.origin() + suffix() + SEP;
	env.partition = suffix;
	env.crossSite = () => {
		suffix();
		return cross;
	};
	const NativeBC = win.BroadcastChannel;
	const deny = (what) =>
		domException(win, `Failed to read the '${what}' property from 'Window': The document is sandboxed and lacks the 'allow-same-origin' flag.`, 'SecurityError');

	// the real localStorage, for the cookie mirror below: taken before the
	// getter is replaced by the partitioned one
	const nLS = Object.getOwnPropertyDescriptor(win, 'localStorage')?.get;

	// --- Web Storage -------------------------------------------------------------
	const S = win.Storage?.prototype;
	// taken before the page can patch them: what a page puts on Storage.prototype
	// runs for its own calls only, and never sees the cookie mirror
	const nStorage = S && { get: S.getItem, set: S.setItem, remove: S.removeItem, key: S.key, length: Object.getOwnPropertyDescriptor(S, 'length').get };
	// wrapper -> what it stands for, known to every realm of the tab
	const { areas } = h;
	if (S) {
		// the prototype's own members work on a wrapper, so a page that calls
		// them on one, or wraps them, gets the partition
		const hook = (name, run) =>
			method(h, S, name, function (n, ...a) {
				const area = areas.get(this);
				if (!area) return n.apply(this, a);
				// (too few arguments: the native's to refuse, on a Storage of its own)
				return a.length < n.length ? n.apply(nLS.call(win), a) : run(area, a);
			});
		hook('getItem', (s, [k]) => s.get(k));
		hook('setItem', (s, [k, v]) => s.set(k, v));
		hook('removeItem', (s, [k]) => s.remove(k));
		hook('key', (s, [i]) => s.keys()[i >>> 0] ?? null);
		hook('clear', (s) => {
			for (const k of s.keys()) s.remove(k);
		});
		accessor(h, S, 'length', function (g) {
			const area = areas.get(this);
			return area ? area.keys().length : g.call(this);
		});
	}
	const wrapStorage = (raw) => {
		const keys = () => {
			const p = pfx();
			const out = [];
			const n = nStorage.length.call(raw);
			for (let i = 0; i < n; i++) {
				const k = nStorage.key.call(raw, i);
				if (k !== null && k.startsWith(p)) out.push(k.slice(p.length));
			}
			return out;
		};
		const target = Object.create(S);
		// a key that is one of the rewriter's names (s[k] with k "top" reaches
		// here as $dy$top) is the page's key
		const own = (p) => (p === '$dy$loc$' ? 'location' : p === '$dy$top' ? 'top' : p === '$dy$eval' ? 'eval' : p);
		const item = (p) => nStorage.get.call(raw, pfx() + p);
		const proxy = new Proxy(target, {
			get(t, p, receiver) {
				p = own(p);
				// the prototype's members, a page's among them: items do not hide them
				if (typeof p === 'symbol' || p in S) return Reflect.get(S, p, receiver);
				const v = item(p);
				return v === null ? undefined : v;
			},
			set(t, p, v) {
				p = own(p);
				if (typeof p === 'symbol') return false;
				nStorage.set.call(raw, pfx() + p, v);
				return true;
			},
			has(t, p) {
				p = own(p);
				if (typeof p === 'symbol' || p in S) return p in S;
				return item(p) !== null;
			},
			deleteProperty(t, p) {
				if (typeof p !== 'symbol') nStorage.remove.call(raw, pfx() + p);
				return true;
			},
			ownKeys() {
				return keys();
			},
			getOwnPropertyDescriptor(t, p) {
				if (typeof p === 'symbol') return undefined;
				const v = item(p);
				return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
			},
			defineProperty(t, p, d) {
				if ('value' in d) nStorage.set.call(raw, pfx() + p, d.value);
				return true;
			},
			getPrototypeOf: () => S,
		});
		// (other realms see these: none hands out the Storage itself, which
		// holds every origin's keys)
		areas.set(proxy, {
			get: (k) => item(`${k}`),
			set: (k, v) => nStorage.set.call(raw, `${pfx()}${k}`, v),
			remove: (k) => nStorage.remove.call(raw, `${pfx()}${k}`),
			keys,
		});
		raws.set(proxy, raw);
		return proxy;
	};
	const raws = new WeakMap(); // this realm's wrappers -> their Storage
	const wrapped = new WeakMap();
	for (const name of ['localStorage', 'sessionStorage']) {
		const d = Object.getOwnPropertyDescriptor(win, name);
		if (!d?.get) continue;
		Object.defineProperty(win, name, {
			configurable: true,
			enumerable: d.enumerable,
			get: h.disguise(
				function () {
					if (env.origin() === 'null') throw deny(name);
					const raw = d.get.call(win);
					let w = wrapped.get(raw);
					if (!w) wrapped.set(raw, (w = wrapStorage(raw)));
					return w;
				},
				d.get,
			),
		});
	}
	// storage events: only this origin's keys, as this origin sees them
	if (env.isWindow && win.StorageEvent) {
		const NSE = win.StorageEvent;
		const SE = NSE.prototype;
		const nKey = Object.getOwnPropertyDescriptor(SE, 'key').get;
		win.addEventListener(
			'storage',
			(e) => {
				// (an event the page made and dispatched itself passes)
				if (!e.isTrusted) return;
				const k = nKey.call(e);
				if (k !== null && !k.startsWith(pfx())) e.stopImmediatePropagation();
			},
			true,
		);
		accessor(h, SE, 'key', function (g) {
			const k = g.call(this);
			return k === null ? null : k.slice(k.indexOf(SEP) + 1);
		});
		accessor(h, SE, 'url', function (g) {
			return env.unwrap(g.call(this));
		});
		accessor(h, SE, 'storageArea', function (g) {
			const a = g.call(this);
			return a ? (wrapped.get(a) ?? a) : a;
		});
		// a page making one names its storage, which is a wrapper
		construct(h, win, 'StorageEvent', ([type, init], nt) => {
			const raw = raws.get(init?.storageArea);
			return Reflect.construct(NSE, [type, raw ? { ...init, storageArea: raw } : init], nt);
		});
	}

	// --- IndexedDB -------------------------------------------------------------------
	if (win.IDBFactory) {
		const F = win.IDBFactory.prototype;
		const guard = () => {
			if (env.origin() === 'null') throw domException(win, 'Access to the IndexedDB API is denied in this context.', 'SecurityError');
		};
		method(h, F, 'open', function (n, name, ...rest) {
			guard();
			return n.call(this, pfx() + name, ...rest);
		});
		method(h, F, 'deleteDatabase', function (n, name) {
			guard();
			return n.call(this, pfx() + name);
		});
		method(h, F, 'databases', async function (n) {
			guard();
			const p = pfx();
			return (await n.call(this)).filter((d) => d.name.startsWith(p)).map((d) => ({ ...d, name: d.name.slice(p.length) }));
		});
		accessor(h, win.IDBDatabase.prototype, 'name', function (g) {
			const v = g.call(this);
			return v.slice(v.indexOf(SEP) + 1);
		});
	}

	// --- Cache Storage --------------------------------------------------------------
	if (win.CacheStorage) {
		const C = win.CacheStorage.prototype;
		for (const m of ['open', 'has', 'delete'])
			method(h, C, m, function (n, name, ...rest) {
				return n.call(this, pfx() + name, ...rest);
			});
		method(h, C, 'keys', async function (n) {
			const p = pfx();
			return (await n.call(this)).filter((k) => k.startsWith(p)).map((k) => k.slice(p.length));
		});
		method(h, C, 'match', async function (n, req, o = {}) {
			if (!(this instanceof win.CacheStorage)) return n.call(this, req, o);
			if (o.cacheName !== undefined) return n.call(this, req, { ...o, cacheName: pfx() + o.cacheName });
			for (const k of await this.keys()) {
				const r = await (await this.open(k)).match(req, o);
				if (r) return r;
			}
			return undefined;
		});
	}

	// --- the origin private file system ---------------------------------------------
	if (win.StorageManager && win.FileSystemDirectoryHandle) {
		// (natives: nothing of the page's gets to hold the real root)
		const nDirectory = win.FileSystemDirectoryHandle.prototype.getDirectoryHandle;
		const nThen = win.Promise.prototype.then;
		method(h, win.StorageManager.prototype, 'getDirectory', function (n) {
			if (env.origin() === 'null') return win.Promise.reject(domException(win, 'Storage directory access is denied.', 'SecurityError'));
			const name = FS_DIR + encodeURIComponent(pfx());
			return nThen.call(n.call(this), (root) => nDirectory.call(root, name, { create: true }));
		});
		accessor(h, win.FileSystemHandle.prototype, 'name', function (g) {
			const v = g.call(this);
			return v.startsWith(FS_DIR) ? '' : v;
		});
	}

	// --- storage buckets: a bucket's name starts with a hash of its partition ------
	const subtle = win.crypto?.subtle;
	if (win.StorageBucketManager && subtle) {
		const B = win.StorageBucketManager.prototype;
		const digest = subtle.digest;
		const tag = async () => {
			if (env.origin() === 'null') throw domException(win, 'The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError');
			const d = new Uint8Array(await digest.call(subtle, 'SHA-256', new TextEncoder().encode(pfx())));
			return `${Array.from(d.subarray(0, 8), (b) => b.toString(16).padStart(2, '0')).join('')}-`;
		};
		// a name is [a-z0-9_-], 64 at most, 17 of them the hash's: what does not
		// fit goes to the native as something it refuses
		const fits = /^[a-z0-9][a-z0-9_-]{0,46}$/;
		for (const m of ['open', 'delete'])
			method(h, B, m, async function (n, ...a) {
				if (!a.length) return n.call(this);
				const name = `${a[0]}`;
				const t = await tag();
				a[0] = fits.test(name) ? t + name : name.length > 47 ? '' : name;
				return n.apply(this, a);
			});
		method(h, B, 'keys', async function (n) {
			const t = await tag();
			return (await n.call(this)).filter((k) => k.startsWith(t)).map((k) => k.slice(t.length));
		});
		accessor(h, win.StorageBucket?.prototype, 'name', function (g) {
			const v = g.call(this);
			return v.slice(v.indexOf('-') + 1);
		});
	}

	// --- BroadcastChannel and Web Locks ------------------------------------------
	if (win.BroadcastChannel) {
		const NB = win.BroadcastChannel;
		construct(h, win, 'BroadcastChannel', ([name], nt) => Reflect.construct(NB, [pfx() + name], nt));
		accessor(h, NB.prototype, 'name', function (g) {
			const v = g.call(this);
			return v.slice(v.indexOf(SEP) + 1);
		});
	}
	if (win.LockManager) {
		const L = win.LockManager.prototype;
		method(h, L, 'request', function (n, name, ...rest) {
			return n.call(this, pfx() + name, ...rest);
		});
		method(h, L, 'query', async function (n) {
			const p = pfx();
			const r = await n.call(this);
			const strip = (list) => (list || []).filter((l) => l.name.startsWith(p)).map((l) => ({ ...l, name: l.name.slice(p.length) }));
			return { held: strip(r.held), pending: strip(r.pending) };
		});
	}

	// --- cookies: a synchronous mirror of the service worker's jar -------------
	// document.cookie can not wait for the worker. What is mirrored is what
	// this site's script may read: the worker sends no realm an HttpOnly cookie,
	// nor another site's (in localStorage under keys no page partition can
	// reach, and over a channel of the site's own)
	if (!env.isWindow) return;
	const MIRROR = '\u0002dy-cookies';
	let ls = null;
	try {
		ls = nLS ? nLS.call(win) : null;
		// (earlier versions kept every site's here, HttpOnly ones included)
		if (ls) {
			nStorage.remove.call(ls, MIRROR);
			nStorage.remove.call(ls, `${MIRROR}v`);
		}
	} catch {}
	const random = win.Math?.random ?? Math.random;
	const D = win.Document.prototype;
	const cookieUrl = () => {
		const u = env.href();
		return u.startsWith('http') ? u : env.parent ? env.parent.href() : u;
	};
	const listen = (of) => {
		try {
			const channel = new NativeBC(`dynamo-cookies:${of}`);
			channel.onmessage = (e) => {
				const d = e.data;
				if (of !== ck.site || !Array.isArray(d?.list)) return;
				// a write the worker refused (an HttpOnly cookie's name) is not replayed
				if (d.refused !== undefined) ck.pending = ck.pending.filter((p) => p.line !== d.refused);
				// (catching up is no change)
				const behind = ck.stale !== undefined;
				ck.load(d.list, d.v);
				ck.stale = undefined;
				ck.save();
				ck.notify(behind);
			};
			return channel;
		} catch {
			return null;
		}
	};
	const ck = {
		jar: new CookieJar(),
		v: -1,
		/** what of the mirror is loaded: every save writes a new one */
		stamp: null,
		pending: [],
		url: null,
		site: null,
		channel: null,
		/** every cookieStore looking at the jar, to tell of its changes */
		watchers: new Set(),
		notify(silent) {
			for (const watch of ck.watchers) watch(silent);
		},
		load(list, v) {
			const j = new CookieJar();
			j.load(list);
			const now = Date.now();
			ck.pending = ck.pending.filter((p) => now - p.t < 3000);
			for (const p of ck.pending) j.set(p.line, p.url, { http: false });
			ck.jar = j;
			ck.v = v;
		},
		read() {
			if (!ls || !ck.site) return;
			try {
				const stamp = nStorage.get.call(ls, `${MIRROR}:${ck.site}:v`);
				if (stamp === ck.stamp) return;
				const raw = nStorage.get.call(ls, `${MIRROR}:${ck.site}`);
				ck.load(raw ? JSON.parse(raw) : [], stamp === null ? -1 : Number.parseFloat(stamp));
				ck.stamp = stamp;
			} catch {}
		},
		/** move to the site the document is of now (a reused Window goes on to others) */
		follow(rebooted) {
			const url = cookieUrl();
			if (url === ck.url && !rebooted) return;
			ck.url = url;
			let next = '';
			try {
				const u = new URL(url);
				if (u.protocol === 'http:' || u.protocol === 'https:') next = site(u.hostname);
			} catch {}
			if (next === ck.site && !rebooted) return;
			if (next !== ck.site) {
				ck.channel?.close();
				Object.assign(ck, { site: next, jar: new CookieJar(), v: -1, stamp: null, pending: [], channel: next ? listen(next) : null });
			}
			ck.stale = undefined;
			ck.read();
			if (next && typeof env.cfg.v === 'number' && ck.v < env.cfg.v) {
				// the mirror is behind the worker: ask for a fresh dump, and until
				// it comes trust what this document was served with
				ck.stale = env.cfg.c ?? '';
				try {
					env.send({ dy: 'cookies?', url });
				} catch {}
			}
		},
		sync() {
			ck.follow();
			ck.read();
		},
		/**
		 * Every write is a storage event in every proxied frame, carrying the old
		 * and new value, and every frame of the site hears of every change: only
		 * what is not there already is written. (Written by all of them, a page of
		 * ad frames queued events faster than it took them, by gigabytes.)
		 */
		save() {
			if (!ls || !ck.site) return;
			try {
				const key = `${MIRROR}:${ck.site}`;
				const stored = nStorage.get.call(ls, `${key}:v`);
				const at = stored === null ? -1 : Number.parseFloat(stored);
				// a later change is mirrored already: the next read() takes it up
				if (at > ck.v) {
					ck.stamp = null;
					return;
				}
				const list = JSON.stringify(ck.jar.dump());
				const same = list === nStorage.get.call(ls, key);
				if (same && at === ck.v) {
					ck.stamp = stored;
					return;
				}
				if (!same) nStorage.set.call(ls, key, list);
				ck.stamp = `${ck.v} ${random()}`;
				nStorage.set.call(ls, `${key}:v`, ck.stamp);
			} catch {}
		},
	};
	env.cookies = ck;
	ck.follow();
	const rebooted = env.onreboot;
	env.onreboot = () => {
		rebooted?.();
		ck.follow(true);
	};
	/** which cookies a script here sees */
	const seen = () => ({ http: false, sameSite: env.crossSite() ? 'none' : 'strict' });
	/** store one Set-Cookie line from script; false: it was refused */
	const put = (line) => {
		const url = cookieUrl();
		ck.sync();
		try {
			if (ck.stale !== undefined) {
				// fold what this document was served with in first
				for (const part of ck.stale.split('; ')) if (part && !ck.jar.header(url, { http: false }).includes(part)) ck.jar.set(part, url, { http: false });
				ck.stale = undefined;
				ck.notify(true);
			}
			if (!ck.jar.set(line, url, { http: false, sameSiteContext: env.crossSite() ? 'none' : 'strict' })) return false;
		} catch {
			return false;
		}
		ck.pending.push({ line, url, t: Date.now() });
		ck.save();
		try {
			env.send({ dy: 'cookie', line, url });
		} catch {}
		ck.notify();
		return true;
	};
	// Another document, reached with an accessor borrowed from another realm (a
	// fresh frame's Document.prototype): the native would read and write the
	// cookies of the page dynamo is served from. Its window's runtime answers,
	// if that is one of this origin; a document with no window has no cookies.
	const nView = Object.getOwnPropertyDescriptor(D, 'defaultView')?.get;
	const sameOrigin = (w) => {
		const origin = env.origin();
		try {
			return origin !== 'null' && w[KEY]?.origin() === origin;
		} catch {
			return false;
		}
	};
	accessor(
		h,
		D,
		'cookie',
		function (g) {
			if (this !== win.document) {
				// (the native getter of defaultView refuses what is no document)
				const w = nView.call(this);
				if (!w) return g.call(this);
				return sameOrigin(w) ? w.document.cookie : '';
			}
			if (env.origin() === 'null') throw domException(win, "Failed to read the 'cookie' property from 'Document': The document is sandboxed and lacks the 'allow-same-origin' flag.", 'SecurityError');
			ck.sync();
			if (ck.stale !== undefined) return ck.stale;
			try {
				return ck.jar.header(cookieUrl(), seen());
			} catch {
				return '';
			}
		},
		function (s, v) {
			if (this !== win.document) {
				const w = nView.call(this);
				if (!w) return s.call(this, v);
				if (sameOrigin(w)) w.document.cookie = v;
				return;
			}
			if (env.origin() === 'null') throw domException(win, "Failed to set the 'cookie' property on 'Document': The document is sandboxed and lacks the 'allow-same-origin' flag.", 'SecurityError');
			put(String(v));
		},
	);
	installCookieStore(env, ck, cookieUrl, seen, put);
}

// a worker of a partitioned document finds the partition in its name, which
// reads as the page gave it
function workerPartition({ win, h }) {
	let o = win;
	while (o && !Object.hasOwn(o, 'name')) o = Object.getPrototypeOf(o);
	const name = (o && Object.getOwnPropertyDescriptor(o, 'name').get?.call(win)) || '';
	const i = name.lastIndexOf(PARTITION);
	if (i === -1) return '';
	accessor(h, o, 'name', function (g) {
		return g.call(this).slice(0, i);
	});
	return name.slice(i + PARTITION.length);
}

// cookieStore: the jar document.cookie sees, through the other API
function installCookieStore(env, ck, cookieUrl, seen, put) {
	const { win, h } = env;
	const store = win.cookieStore;
	if (!store || !win.CookieStore) return;
	const P = win.CookieStore.prototype;
	const CookieChangeEvent = win.CookieChangeEvent;
	const nDispatch = win.EventTarget.prototype.dispatchEvent;
	const nTimeout = win.setTimeout;

	const visible = () => {
		ck.sync();
		if (ck.stale !== undefined)
			return ck.stale
				.split('; ')
				.filter(Boolean)
				.map((part) => {
					const i = part.indexOf('=');
					return { name: i === -1 ? '' : part.slice(0, i), value: part.slice(i + 1), hostOnly: true, path: '/', expires: null, secure: false, sameSite: 'lax' };
				});
		return ck.jar.list(cookieUrl(), seen());
	};
	// Gecko's items are a name and a value; Blink's say everything
	const item = (c, gone) => {
		if (env.gecko) return gone ? { name: c.name } : { name: c.name, value: c.value };
		const domain = c.hostOnly ? null : c.domain;
		const { name, path, sameSite, secure } = c;
		return gone ? { domain, name, partitioned: false, path, sameSite, secure } : { domain, expires: c.expires, name, partitioned: false, path, sameSite, secure, value: c.value };
	};

	// --- change events, from whatever changes the jar
	const snapshot = () => new Map(visible().map((c) => [`${c.domain};${c.path};${c.name}`, c]));
	let last = snapshot();
	const watch = (silent) => {
		if (win.closed) return void ck.watchers.delete(watch);
		const now = snapshot();
		const changed = [];
		const deleted = [];
		if (!silent) {
			for (const [k, c] of now) if (last.get(k)?.value !== c.value) changed.push(item(c));
			for (const [k, c] of last) if (!now.has(k)) deleted.push(item(c, true));
		}
		last = now;
		if (changed.length || deleted.length) nTimeout.call(win, () => nDispatch.call(store, new CookieChangeEvent('change', { changed, deleted })), 0);
	};
	ck.watchers.add(watch);
	// the engine's own events tell of the proxy's cookies, not the site's
	store.addEventListener(
		'change',
		(e) => {
			if (e.isTrusted) e.stopImmediatePropagation();
		},
		true,
	);

	// --- reading and writing
	const fail = (op, message, name = 'TypeError') => {
		const text = env.gecko ? `CookieStore.${op}: ${message}` : `Failed to execute '${op}' on 'CookieStore': ${message}`;
		throw name === 'TypeError' ? new win.TypeError(text) : domException(win, text, name);
	};
	const trim = (s) => `${s}`.replace(/^[\t ]+|[\t ]+$/g, '');
	const isDict = (a) => a === undefined || a === null || typeof a === 'object' || typeof a === 'function';
	// (name) or ({ name, url })
	const query = (op, a) => {
		if (!isDict(a)) return { name: trim(a) };
		const name = a?.name === undefined ? undefined : trim(a.name);
		const url = a?.url;
		if (url !== undefined) {
			const here = cookieUrl();
			if (new URL(`${url}`, here).href.split('#')[0] !== here.split('#')[0]) fail(op, 'URL must match the document URL');
		}
		return { name, url };
	};
	const matching = (name) => {
		const list = visible();
		return name === undefined ? list : list.filter((c) => c.name === name);
	};
	const malformed = 'Cookie was malformed and could not be stored, due to problem(s) while parsing.';
	// the name, path and domain set() and delete() are given
	const target = (op, o) => {
		const name = trim(o.name);
		let path = o.path === undefined ? '/' : `${o.path}`;
		if (!path.startsWith('/')) fail(op, 'Cookie path must start with "/"');
		if (!path.endsWith('/')) path += '/';
		const domain = o.domain === undefined || o.domain === null ? '' : `${o.domain}`.toLowerCase();
		if (domain) {
			if (domain.startsWith('.')) fail(op, 'Cookie domain cannot start with "."');
			const host = new URL(cookieUrl()).hostname;
			if (host !== domain && !host.endsWith(`.${domain}`)) fail(op, 'Cookie domain must domain-match current host');
		}
		if (/[\x00-\x08\x0a-\x1f\x7f;=]/.test(name) || /[\x00-\x1f\x7f;]/.test(path) || path.length > 1024 || /;/.test(domain)) fail(op, malformed);
		return { name, path, domain };
	};
	const write = (op, pair, { path, domain }, sameSite, rest) => {
		if (!put(`${pair}; Path=${path}; Secure; SameSite=${sameSite}${domain && `; Domain=${domain}`}${rest}`)) fail(op, 'An unknown error occurred while writing the cookie.');
	};
	const methods = {
		get: (a) => {
			const { name, url } = query('get', a[0]);
			if (name === undefined && url === undefined) fail('get', 'CookieStoreGetOptions must not be empty');
			const c = matching(name)[0];
			return c ? item(c) : null;
		},
		getAll: (a) => matching(query('getAll', a[0]).name).map((c) => item(c)),
		set: (a) => {
			const o = a.length > 1 ? { name: `${a[0]}`, value: `${a[1]}` } : a[0];
			if (typeof o !== 'object' || o === null || o.name === undefined || o.value === undefined) fail('set', 'required member name or value is undefined.');
			const at = target('set', o);
			const value = trim(o.value);
			const sameSite = o.sameSite === undefined ? 'strict' : `${o.sameSite}`;
			const expires = o.expires === undefined || o.expires === null ? null : Number(o.expires);
			const maxAge = o.maxAge === undefined || o.maxAge === null ? null : Number(o.maxAge);
			if (sameSite !== 'strict' && sameSite !== 'lax' && sameSite !== 'none') fail('set', `The provided value '${sameSite}' is not a valid enum value of type CookieSameSite.`);
			if (expires !== null && maxAge !== null) fail('set', 'Cookie cannot have both expires and maxAge.');
			if (/[\x00-\x08\x0a-\x1f\x7f;]/.test(value) || (!at.name && (!value || value.includes('='))) || at.name.length + value.length > 4096) fail('set', malformed);
			if ((expires !== null && !Number.isFinite(expires)) || (maxAge !== null && !Number.isFinite(maxAge))) fail('set', malformed);
			const life = expires !== null ? `; Expires=${new Date(expires).toUTCString()}` : maxAge !== null ? `; Max-Age=${Math.trunc(maxAge)}` : '';
			write('set', `${at.name && `${at.name}=`}${value}`, at, sameSite, life);
		},
		delete: (a) => {
			if (!a.length) fail('delete', '1 argument required, but only 0 present.');
			const o = typeof a[0] === 'object' && a[0] !== null ? a[0] : { name: `${a[0]}` };
			if (o.name === undefined) fail('delete', 'required member name is undefined.');
			const at = target('delete', o);
			write('delete', at.name ? `${at.name}=` : 'deleted', at, env.crossSite() ? 'none' : 'strict', '; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
		},
	};
	for (const [op, run] of Object.entries(methods))
		method(h, P, op, function (n, ...a) {
			if (this !== store) return n.apply(this, a);
			// (the executor's throws reject)
			return new win.Promise((resolve) => {
				if (env.origin() === 'null') fail(op, 'Access to the CookieStore API is denied in this context.', 'SecurityError');
				resolve(run(a));
			});
		});
}
