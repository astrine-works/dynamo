// The page's location: a Location-like object over the real URL.
import { hidden } from './core.js';

const PARTS = ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'];

/**
 * @param {object} env the window's environment (see index.js)
 */
export function createLocation(env) {
	const { win, h, codec } = env;
	const native = env.nativeLocation;
	const proto = win.Location?.prototype ?? Object.prototype;
	const loc = Object.create(proto);
	let lastHref = null;
	let lastUrl = null;
	const url = () => {
		const href = env.href();
		if (href !== lastHref) {
			lastHref = href;
			try {
				lastUrl = new URL(href);
			} catch {
				lastUrl = null;
			}
		}
		return lastUrl;
	};
	const go = (to, replace) => env.navigate(to, replace);
	const fn = (name, f) => h.disguise(f, null, name);

	const desc = {};
	desc.ancestorOrigins = {
		get: fn('get ancestorOrigins', () => env.ancestorOrigins()),
		enumerable: true,
		configurable: false,
	};
	for (const part of PARTS) {
		const d = {
			get: fn(`get ${part}`, () => {
				const u = url();
				if (u === null) return part === 'href' ? env.href() : part === 'origin' ? env.origin() : '';
				if (part === 'origin') return env.origin();
				return u[part];
			}),
			enumerable: true,
			configurable: false,
		};
		if (part !== 'origin') {
			d.set = fn(`set ${part}`, (v) => {
				if (part === 'href') return go(String(v), false);
				const u = url();
				if (u === null) return;
				if (part === 'hash') {
					// a fragment navigation never leaves the document
					let s = String(v);
					native.hash = s;
					return;
				}
				const next = new URL(u.href);
				next[part] = String(v);
				if (part === 'search' || part === 'pathname') {
					if (next.href !== u.href) go(next.href, false);
					return;
				}
				go(next.href, false);
			});
		}
		desc[part] = d;
	}
	desc.assign = { value: fn('assign', (v) => go(String(v), false)), enumerable: true, configurable: false, writable: false };
	desc.reload = { value: fn('reload', () => native.reload()), enumerable: true, configurable: false, writable: false };
	desc.replace = { value: fn('replace', (v) => go(String(v), true)), enumerable: true, configurable: false, writable: false };
	desc.toString = { value: fn('toString', () => loc.href), enumerable: true, configurable: false, writable: false };
	desc.valueOf = { value: win.Object.prototype.valueOf, enumerable: false, configurable: false, writable: false };
	desc[Symbol.toPrimitive] = { value: undefined, enumerable: false, configurable: false, writable: false };
	Object.defineProperties(loc, desc);
	return loc;
}

/** the WorkerLocation-like object of a worker */
export function createWorkerLocation(env) {
	const { win, h } = env;
	const proto = win.WorkerLocation?.prototype ?? Object.prototype;
	const loc = Object.create(proto);
	const u = () => new URL(env.href());
	for (const part of PARTS) {
		Object.defineProperty(loc, part, {
			get: h.disguise(() => (part === 'origin' ? env.origin() : u()[part]), null, `get ${part}`),
			enumerable: true,
			configurable: true,
		});
	}
	Object.defineProperty(loc, 'toString', { value: h.disguise(() => env.href(), null, 'toString'), configurable: true, writable: true });
	return loc;
}

/**
 * The names the rewriter puts in scripts: $dy$loc$, $dy$top, $dy$eval as
 * globals and as members of any object, $dy$e and $dy$m as helpers.
 */
export function installGlobals(env) {
	const { win, h } = env;
	const isWindow = env.isWindow;
	const loc = env.location;
	hidden(win, '$dy$loc$', {
		get: h.disguise(() => loc, null, 'get location'),
		set: h.disguise((v) => env.navigate(String(v), false), null, 'set location'),
	});
	hidden(win, '$dy$top', {
		get: h.disguise(() => env.top(), null, 'get top'),
		set: h.disguise(() => {}, null, 'set top'),
	});
	hidden(win, '$dy$eval', { value: env.evalFn, writable: true });
	hidden(win, '$dy$e', { value: (x) => (typeof x === 'string' ? env.rw.js(x) : x) });
	hidden(win, '$dy$m', { value: env.meta });
	// window[k], document[k]: the names the rewriter would have swapped
	hidden(win, '$dy$k', {
		value: (k) => {
			if (typeof k !== 'string') return k;
			switch (k) {
				case 'location':
					return '$dy$loc$';
				case 'top':
					return '$dy$top';
				case 'eval':
					return '$dy$eval';
				case 'postMessage':
					return env.pmSym ?? k;
			}
			return k;
		},
	});

	const KEYP = env.KEY;
	// x.location / x.top / x.eval for any x
	const envOf = (o) => {
		try {
			if (o === null || o === undefined) return null;
			if (o.window === o && o[KEYP] === undefined && isWindow) {
				// a same-origin window the runtime has not reached yet
				env.adopt?.(o);
			}
			if (o.window === o && o[KEYP]) return o[KEYP];
			if (o.nodeType === 9 && o.defaultView && o.defaultView[KEYP]) return o.defaultView[KEYP];
		} catch {}
		return null;
	};
	const OP = win.Object.prototype;
	hidden(OP, '$dy$loc$', {
		get: h.disguise(
			function () {
				if (this !== null && typeof this === 'object') {
					const e = envOf(this);
					if (e) return e.view(e.location, env);
					if (this.nodeType === 9) return null; // a document without a window
				}
				return this.location;
			},
			null,
			'get location',
		),
		set: h.disguise(
			function (v) {
				const e = envOf(this);
				if (e) return e.navigate(String(v), false);
				Object.defineProperty(this, 'location', { value: v, writable: true, enumerable: true, configurable: true });
			},
			null,
			'set location',
		),
	});
	hidden(OP, '$dy$top', {
		get: h.disguise(
			function () {
				const e = envOf(this);
				if (e && e.win === this) return env.view(e.topWin(), env);
				return this.top;
			},
			null,
			'get top',
		),
		set: h.disguise(
			function (v) {
				const e = envOf(this);
				if (e) return;
				Object.defineProperty(this, 'top', { value: v, writable: true, enumerable: true, configurable: true });
			},
			null,
			'set top',
		),
	});
	hidden(OP, '$dy$eval', {
		get: h.disguise(
			function () {
				const e = envOf(this);
				if (e && e.win === this) return e.evalFn;
				return this.eval;
			},
			null,
			'get eval',
		),
		set: h.disguise(
			function (v) {
				Object.defineProperty(this, 'eval', { value: v, writable: true, enumerable: true, configurable: true });
			},
			null,
			'set eval',
		),
	});
}
