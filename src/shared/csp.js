// What a response's headers say of the document that the proxied one still has
// to keep to: who may frame it, and the sandbox it asks for. (The rest of a
// policy is about URLs and scripts that are not what the site served, and the
// browser is not shown it. To the browser every frame is the proxy's own.)

const words = (s) => s.trim().split(/[\t\n\f\r ]+/).filter(Boolean);

/**
 * @param {[string, string][]} headers
 * @returns {{ framers: string[][] | undefined, sandbox: Set<string> | null }}
 *   framers: source lists, each of which every ancestor has to be in; undefined
 *   where anyone may frame it. sandbox: the flags left on, null for none asked for
 */
export function documentPolicy(headers) {
	const all = (name) => headers.filter(([k]) => k.toLowerCase() === name).flatMap(([, v]) => v.split(','));
	const framers = [];
	let sandbox = null;
	for (const policy of all('content-security-policy')) {
		const seen = new Set();
		for (const directive of policy.split(';')) {
			const [name, ...values] = words(directive);
			const n = name?.toLowerCase();
			if (n === undefined || seen.has(n)) continue;
			seen.add(n);
			if (n === 'frame-ancestors') framers.push(values);
			else if (n === 'sandbox') {
				const flags = values.map((v) => v.toLowerCase());
				sandbox = new Set(sandbox ? flags.filter((f) => sandbox.has(f)) : flags);
			}
		}
	}
	// (X-Frame-Options counts only where no policy says)
	if (!framers.length) {
		const options = new Set(all('x-frame-options').map((v) => v.trim().toLowerCase()));
		const known = ['deny', 'sameorigin', 'allowall'].some((o) => options.has(o));
		if (options.has('deny') || (known && options.size > 1)) framers.push([]);
		else if (options.has('sameorigin')) framers.push(["'self'"]);
	}
	return { framers: framers.length ? framers : undefined, sandbox };
}

const PORTS = { 'http:': '80', 'https:': '443' };

/** is the origin `ancestor` in a source list of a document whose origin is `self`? */
function listed(list, ancestor, self) {
	if (ancestor === 'null') return false;
	const a = new URL(ancestor);
	const port = a.port || PORTS[a.protocol];
	// (http: covers https: too)
	const scheme = (s) => s === a.protocol || (s === 'http:' && a.protocol === 'https:');
	return list.some((source) => {
		const s = source.toLowerCase();
		if (s === "'self'") return ancestor === self;
		if (s === '*') return true;
		if (/^[a-z][a-z0-9+.-]*:$/.test(s)) return scheme(s);
		const m = /^(?:([a-z][a-z0-9+.-]*:)\/\/)?(\*|(?:\*\.)?[^\s:/*']+)(?::(\d+|\*))?(?:\/.*)?$/.exec(s);
		if (!m || !scheme(m[1] ?? (self === 'null' ? a.protocol : new URL(self).protocol))) return false;
		const [, , host, p] = m;
		if (host !== '*' && (host.startsWith('*.') ? !a.hostname.endsWith(host.slice(1)) : a.hostname !== host)) return false;
		return p === '*' || (p === undefined ? port === PORTS[a.protocol] : port === p || (p === '80' && port === '443'));
	});
}

/** may a document of `self` with these `framers` be where its `ancestors` (origins) have it? */
export const mayFrame = (framers, ancestors, self) => !framers || framers.every((list) => ancestors.every((a) => listed(list, a, self)));
