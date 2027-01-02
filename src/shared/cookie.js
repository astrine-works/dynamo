// A cookie jar after RFC 6265bis, the way Chrome applies it: host-only and
// domain cookies, default paths, Max-Age/Expires, Secure, HttpOnly,
// SameSite (Lax by default), the __Secure- and __Host- prefixes,
// "SameSite=None requires Secure", public suffixes, and size and count limits.

import PSL from './psl.js';

const isSecureUrl = (u) =>
	u.protocol === 'https:' ||
	u.hostname === 'localhost' ||
	u.hostname.endsWith('.localhost') ||
	u.hostname === '127.0.0.1' ||
	u.hostname === '[::1]';

function defaultPath(u) {
	const p = u.pathname;
	if (!p.startsWith('/')) return '/';
	const i = p.lastIndexOf('/');
	return i <= 0 ? '/' : p.slice(0, i);
}

function domainMatch(host, domain) {
	return host === domain || (host.endsWith(`.${domain}`) && !/^\d+\.\d+\.\d+\.\d+$/.test(host));
}

function pathMatch(reqPath, cookiePath) {
	if (reqPath === cookiePath) return true;
	if (reqPath.startsWith(cookiePath)) {
		return cookiePath.endsWith('/') || reqPath.charCodeAt(cookiePath.length) === 47;
	}
	return false;
}

/** the Public Suffix List's rules, labels reversed; unpacked on first use */
let rules = null;

function unpack() {
	const set = new Set();
	let prev = '';
	for (const entry of PSL.match(/[A-Z][^A-Z]*/g)) {
		prev = prev.slice(0, entry.charCodeAt(0) - 65) + entry.slice(1);
		set.add(prev);
	}
	return set;
}

/** how many of the host's trailing labels are its public suffix */
function suffixLength(labels) {
	rules ??= unpack();
	let key = '';
	let length = 1; // an unlisted TLD is one
	for (let n = 1; n <= labels.length; n++) {
		const label = labels[labels.length - n];
		if (key) {
			if (rules.has(`${key}.!${label}`)) return n - 1;
			if (rules.has(`${key}.*`)) length = n;
			key += `.${label}`;
		} else key = label;
		if (rules.has(key)) length = n;
	}
	return length;
}

const isIp = (host) => host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host);

/** the parts of a hostname (as URL gives it), and how long its suffix is */
function split(host) {
	const dot = host.endsWith('.') ? '.' : '';
	const labels = (dot ? host.slice(0, -1) : host).split('.');
	return { labels, dot, suffix: suffixLength(labels) };
}

function isPublicSuffix(host) {
	if (isIp(host)) return false;
	const { labels, suffix } = split(host);
	return suffix === labels.length;
}

/**
 * the registrable domain (the public suffix and one label more): what makes
 * two hosts the same site. An IP address or a bare suffix is its own.
 */
export function site(host) {
	if (isIp(host)) return host;
	const { labels, dot, suffix } = split(host);
	return labels.length <= suffix + 1 ? host : labels.slice(-suffix - 1).join('.') + dot;
}

// what Chrome and Firefox allow: bytes of name and value together, bytes of
// one attribute, cookies per site (purged down to PURGE_TO when exceeded)
const MAX_PAIR = 4096;
const MAX_ATTRIBUTE = 1024;
const MAX_PER_SITE = 180;
const PURGE_TO = 150;
// Chrome's "Lax-allow-unsafe": how young a cookie without SameSite goes with a
// cross-site POST navigation
const LAX_UNSAFE_MS = 120_000;

const encoder = new TextEncoder();
/** is s longer than max bytes of UTF-8? (encodes only when it could be) */
const longer = (s, max) => s.length > max || (s.length * 3 > max && encoder.encode(s).length > max);

export class CookieJar {
	constructor() {
		/** @type {Map<string, object>} */
		this.map = new Map();
		this.onchange = null;
	}

	/**
	 * store one Set-Cookie line received for `url`
	 * @param {string} line
	 * @param {URL | string} url
	 * @param {{ http?: boolean, sameSiteContext?: 'strict' | 'lax' | 'lax-post' | 'none' }} [opts]
	 *   http: false when set from script (document.cookie), which can not
	 *   touch HttpOnly cookies
	 */
	set(line, url, opts = {}) {
		const u = typeof url === 'string' ? new URL(url) : url;
		const http = opts.http !== false;
		const parts = String(line).split(';');
		const first = parts.shift();
		const eq = first.indexOf('=');
		let name = eq === -1 ? '' : first.slice(0, eq).trim();
		let value = (eq === -1 ? first : first.slice(eq + 1)).trim();
		if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) {
			/* keep quotes, as browsers do */
		}
		if (!name && !value) return false;
		if (/[\x00-\x08\x0a-\x1f\x7f]/.test(name + value)) return false;
		// (sent, it would read as the cookie its value names)
		if (!name && /^__(?:secure|host)-/i.test(value)) return false;
		if (longer(name + value, MAX_PAIR)) return false;
		const now = Date.now();
		let expires = null;
		let maxAgeSeen = false;
		let domain = null;
		let path = null;
		let secure = false;
		let httpOnly = false;
		let sameSite = 'lax';
		let sameSiteGiven = false;
		for (const part of parts) {
			const i = part.indexOf('=');
			const key = (i === -1 ? part : part.slice(0, i)).trim().toLowerCase();
			const val = i === -1 ? '' : part.slice(i + 1).trim();
			if (longer(val, MAX_ATTRIBUTE)) continue;
			switch (key) {
				case 'expires':
					if (!maxAgeSeen) {
						const t = Date.parse(val.replace(/-/g, ' '));
						if (!Number.isNaN(t)) expires = t;
					}
					break;
				case 'max-age': {
					if (/^-?\d+$/.test(val)) {
						const s = Number(val);
						expires = s <= 0 ? 0 : now + s * 1000;
						maxAgeSeen = true;
					}
					break;
				}
				case 'domain':
					if (val) domain = val.replace(/^\./, '').toLowerCase();
					break;
				case 'path':
					if (val.startsWith('/')) path = val;
					break;
				case 'secure':
					secure = true;
					break;
				case 'httponly':
					httpOnly = true;
					break;
				case 'samesite': {
					const v = val.toLowerCase();
					if (v === 'strict' || v === 'lax' || v === 'none') {
						sameSite = v;
						sameSiteGiven = true;
					}
					break;
				}
			}
		}
		const host = u.hostname.toLowerCase();
		let hostOnly = true;
		if (domain !== null) {
			if (!domainMatch(host, domain)) return false;
			// Domain= a public suffix: refused, unless it names the host itself,
			// which then keeps the cookie to itself
			if (isPublicSuffix(domain)) {
				if (domain !== host) return false;
			} else hostOnly = false;
		}
		if (hostOnly) domain = host;
		if (path === null) path = defaultPath(u);
		const secureUrl = isSecureUrl(u);
		if (secure && !secureUrl) return false;
		if (sameSite === 'none' && !secure) return false;
		if (httpOnly && !http) return false;
		// a cross-site context may only set SameSite=None cookies
		if (opts.sameSiteContext === 'none' && sameSite !== 'none') return false;
		// (in any case: some servers read the names so)
		if (/^__secure-/i.test(name) && !secure) return false;
		if (/^__host-/i.test(name) && (!secure || !hostOnly || path !== '/')) return false;
		// a non-secure origin may not put a cookie in the place of a Secure one,
		// under another domain or path either
		if (!secureUrl)
			for (const c of this.map.values())
				if (c.secure && c.name === name && (domainMatch(c.domain, domain) || domainMatch(domain, c.domain)) && pathMatch(path, c.path) && !(c.expires !== null && c.expires <= now)) return false;
		const key = `${domain};${path};${name}`;
		const old = this.map.get(key);
		if (old?.httpOnly && !http) return false;
		if (expires !== null && expires <= now) {
			if (old) {
				this.map.delete(key);
				this.changed(domain);
			}
			return true;
		}
		this.map.set(key, {
			name,
			value,
			domain,
			hostOnly,
			path,
			expires,
			secure,
			httpOnly,
			sameSite,
			sameSiteGiven,
			// as Chrome: a new value is a new cookie to Lax-allow-unsafe
			created: old?.value === value ? old.created : now + this.map.size * 1e-6,
			accessed: now,
		});
		if (!old) this.evict(domain);
		this.changed(domain);
		return true;
	}

	/**
	 * store a cookie given by its parts, as dump() gives them, under the rules a
	 * Set-Cookie line is held to. One that has expired removes the one there is
	 * @param {{ name?: string, value?: string, domain: string, hostOnly?: boolean, path?: string, expires?: number | string | null, secure?: boolean, httpOnly?: boolean, sameSite?: string, sameSiteGiven?: boolean }} c
	 */
	put(c) {
		const name = String(c.name ?? '');
		const value = String(c.value ?? '');
		const host = String(c.domain ?? '').replace(/^\./, '').toLowerCase();
		const path = typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/';
		// (none of these may become an attribute of its own)
		if (name.includes('=') || /;/.test(name + value + path + host)) return false;
		let url;
		try {
			url = new URL(`https://${host}/`);
		} catch {
			return false;
		}
		if (url.hostname !== host) return false;
		let line = `${name}=${value}; Path=${path}`;
		if (!c.hostOnly) line += `; Domain=${host}`;
		const expires = c.expires === null || c.expires === undefined ? NaN : new Date(c.expires).getTime();
		if (!Number.isNaN(expires)) line += `; Expires=${new Date(expires).toUTCString()}`;
		if (c.secure) line += '; Secure';
		if (c.httpOnly) line += '; HttpOnly';
		const sameSite = String(c.sameSite ?? '').toLowerCase();
		// (Lax unsaid is not quite Lax said: see LAX_UNSAFE_MS)
		if (sameSite && (sameSite !== 'lax' || c.sameSiteGiven)) line += `; SameSite=${sameSite}`;
		return this.set(line, url);
	}

	/** remove every cookie, or a site's */
	clear(reg) {
		for (const [key, c] of this.map) {
			if (reg && site(c.domain) !== reg) continue;
			this.map.delete(key);
			this.changed(c.domain);
		}
	}

	/** keep a site within its share: the least recently used go, insecure first */
	evict(domain) {
		if (this.map.size <= MAX_PER_SITE) return;
		const reg = site(domain);
		const sub = `.${reg}`;
		const own = [];
		for (const entry of this.map) {
			const d = entry[1].domain;
			// (the suffix test first: most cookies are other sites')
			if (d === reg || (d.endsWith(sub) && site(d) === reg)) own.push(entry);
		}
		if (own.length <= MAX_PER_SITE) return;
		own.sort(([, a], [, b]) => a.secure - b.secure || (a.accessed ?? a.created) - (b.accessed ?? b.created));
		for (let i = 0; i < own.length - PURGE_TO; i++) this.map.delete(own[i][0]);
	}

	changed(domain) {
		this.onchange?.(domain);
	}

	/** what script of a site may ever read: its cookies but the HttpOnly ones */
	scriptable(reg) {
		const sub = `.${reg}`;
		return this.dump().filter((c) => !c.httpOnly && (c.domain === reg || (c.domain.endsWith(sub) && site(c.domain) === reg)));
	}

	/**
	 * the cookies to send to `url`
	 * @param {URL | string} url
	 * @param {{ http?: boolean, sameSite?: 'strict' | 'lax' | 'lax-post' | 'none' }} [opts]
	 *   sameSite: how far the request's context lets cookies go: 'strict'
	 *   (same-site), 'lax' (a cross-site top-level navigation), 'lax-post' (one
	 *   with an unsafe method), 'none'
	 */
	list(url, opts = {}) {
		const u = typeof url === 'string' ? new URL(url) : url;
		const http = opts.http !== false;
		const ctx = opts.sameSite ?? 'strict';
		const host = u.hostname.toLowerCase();
		const path = u.pathname || '/';
		const secure = isSecureUrl(u);
		const now = Date.now();
		const out = [];
		for (const [key, c] of this.map) {
			if (c.expires !== null && c.expires <= now) {
				this.map.delete(key);
				continue;
			}
			if (c.hostOnly ? host !== c.domain : !domainMatch(host, c.domain)) continue;
			if (!pathMatch(path, c.path)) continue;
			if (c.secure && !secure) continue;
			if (c.httpOnly && !http) continue;
			if (ctx === 'none' && c.sameSite !== 'none') continue;
			if (ctx === 'lax' && c.sameSite === 'strict') continue;
			if (ctx === 'lax-post' && c.sameSite !== 'none' && (c.sameSiteGiven || now - c.created >= LAX_UNSAFE_MS)) continue;
			c.accessed = now;
			out.push(c);
		}
		out.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
		return out;
	}

	/** the Cookie header (or document.cookie) value */
	header(url, opts) {
		return this.list(url, opts)
			.map((c) => (c.name ? `${c.name}=${c.value}` : c.value))
			.join('; ');
	}

	toJSON() {
		return [...this.map.values()].filter((c) => c.expires !== null);
	}

	/** all cookies, session ones included, for persistence */
	dump() {
		return [...this.map.values()];
	}

	load(list) {
		for (const c of list || []) this.map.set(`${c.domain};${c.path};${c.name}`, c);
	}
}
