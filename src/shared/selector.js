// URL attribute selectors, asked of a DOM whose URLs are in proxy form.
//
// `a[href="/login"]` is about what the page wrote, and the element holds
// `/dynamo/~/https:site.com/login`. Only the origin of a proxied URL is
// encoded (url.js), so such a selector becomes the `:is()` of the forms its
// value can take in the DOM, at the specificity of the one it replaces. The
// result has a shape of its own, which untranslate() takes back out of what
// the page reads.

// the attributes whose URLs are rewritten
const NAMES = new Set(['href', 'src', 'action', 'formaction', 'data', 'poster', 'background', 'srcset', 'imagesrcset', 'ping', 'xlink:href']);
/** is there anything here that might need translating? */
export const ATTRIBUTE_HINT = /\[\s*(?:(?:[-\w]+|\*)?\|)?(?:href|src|action|formaction|data|poster|background|srcset|imagesrcset|ping|xlink\\:href)\s*[~|^$*]?=/i;

const ESC = String.raw`\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|[^0-9a-fA-F\n\r\f])`;
const IDENT = String.raw`(?:--|-?(?:[_a-zA-Z\u0080-\uffff]|${ESC}))(?:[-\w\u0080-\uffff]|${ESC})*`;
const WS = String.raw`[ \t\n\r\f]*`;
const STRING = String.raw`"(?:[^"\\\n\r\f]|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n\r\f]|\\(?:\r\n|[\s\S]))*'`;
/** a whole, valid `[name op value flag]` at lastIndex: namespace, name, operator, string, identifier, flag */
export const ATTRIBUTE = new RegExp(
	String.raw`\[${WS}((?:(?:${IDENT}|\*)?\|)?)(${IDENT})${WS}([~|^$*]?=)${WS}(?:(${STRING})|(${IDENT}))(?:${WS}([iIsS])(?![-\w]))?${WS}\]`,
	'y',
);
// what a '[' can hide in, and the '[' itself
const SCAN = /"(?:[^"\\\n\r\f]|\\[\s\S])*"?|'(?:[^'\\\n\r\f]|\\[\s\S])*'?|\/\*[\s\S]*?(?:\*\/|$)|\\[\s\S]|\[/g;

export function cssUnescape(v) {
	if (v.indexOf('\\') === -1) return v;
	return v.replace(
		/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S]))/g,
		(m, hex, newline, char) => {
			if (newline) return '';
			if (!hex) return char;
			const cp = parseInt(hex, 16);
			return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\ufffd' : String.fromCodePoint(cp);
		},
	);
}

/** a CSS string, as CSSOM serialises one */
const cssString = (v) => `"${v.replace(/["\\]/g, '\\$&').replace(/[\x00-\x1f\x7f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;

const parse = (s) => {
	try {
		return new URL(s);
	} catch {
		return null;
	}
};
// all of an http(s) URL after its authority, as serialised
const tail = (u) => u.href.slice(u.href.indexOf('/', u.protocol.length + 2));

/** @param {ReturnType<import('./url.js').createCodec>} codec */
export function createSelectors(codec) {
	const { full, prefix, host } = codec;
	const protoRel = `//${host}${prefix}`;
	const cache = new Map();

	/** `head` + the proxy form of the absolute URL `real`, or null */
	const form = (head, real) => {
		const u = parse(real);
		return u && u.origin !== 'null' ? head + codec.token(u.origin) + tail(u) : null;
	};
	// what `head` + token starts with for `scheme//rest`, `rest` cut anywhere
	const partial = (head, scheme, rest) => {
		if (/[/?#]/.test(rest)) {
			const f = form(head, `${scheme}//${rest}`);
			return f === null ? [] : [f];
		}
		return codec.tokenPrefixes(`${scheme}//${rest.toLowerCase()}`).map((t) => head + t);
	};

	// The DOM forms of the value of `[name op v]`: alternatives to the selector
	// as written ([op, value, also-op, also-value]), and the proxy forms it
	// must not match as written (`not`, prefixes).
	// `own`: the head of a path form of the document's own origin.
	function exact(v, op, own, origin, alts) {
		const m = /^(https?:)?\/\/[^/?#]/i.exec(v);
		if (m) {
			if (m[1]) alts.push([op, form(full, v)]);
			else for (const s of ['https:', 'http:']) alts.push([op, form(protoRel, s + v)]);
		} else if (own && v.charCodeAt(0) === 47 && v.charCodeAt(1) !== 47) {
			const u = parse(origin + v);
			if (u) alts.push([op, own + tail(u)]);
		}
	}

	function starts(v, low, own, origin, alts, not) {
		const schemes = ['https://', 'http://'].filter((s) => s.startsWith(low));
		if (schemes.length) {
			// ("htt" begins the proxy's own URLs too, whatever their scheme)
			if (schemes.length === 2) return;
			if (full.startsWith(low)) not.push(full);
			for (const t of codec.tokenPrefixes(low)) alts.push(['^=', full + t]);
			return;
		}
		const m = /^(https?:)?\/\/([\s\S]+)$/i.exec(v);
		if (m) {
			const head = m[1] ? full : protoRel;
			if (head.startsWith(low)) not.push(head);
			for (const s of m[1] ? [m[1].toLowerCase()] : ['https:', 'http:'])
				for (const f of partial(head, s, m[2])) alts.push(['^=', f]);
		} else if (v.charCodeAt(0) === 47 && v.length > 1 && v.charCodeAt(1) !== 47) {
			if (prefix.startsWith(v)) not.push(prefix);
			const u = own && parse(origin + v);
			if (u) alts.push(['^=', own + tail(u)]);
		}
	}

	// does `v` occur in `head` + '/path' starting inside the head?
	const straddles = (head, v) => {
		const h = `${head}/`.toLowerCase();
		for (let i = 0; i < head.length; i++) {
			const rest = h.slice(i);
			if (rest.startsWith(v) || v.startsWith(rest)) return true;
		}
		return false;
	};

	// host names a selector looks for that an obfuscated token hides: the two
	// likely origins of one, and their path
	const hidden = (v) => {
		const m = codec.obfuscated && /^([\w-]+(?:\.[\w-]+)+(?::\d+)?)(\/[\s\S]*)?$/.exec(v);
		if (!m) return [];
		const out = [];
		for (const s of ['https:', 'http:'])
			for (const h of [m[1], `www.${m[1]}`]) {
				const u = parse(`${s}//${h}${m[2] ?? ''}`);
				if (u) out.push({ token: codec.token(u.origin), path: m[2] === undefined ? '' : tail(u) });
			}
		return out;
	};

	function contains(v, low, own, origin, alts, not) {
		if (v === '/' || v === '//') return;
		const m = /^(https?:)?\/\/([\s\S]*)$/i.exec(v);
		if (m) {
			if (!m[2]) return starts(v, low, own, origin, alts, not);
			// (as written, `*=` still finds one in a query string)
			for (const head of m[1] ? [full] : [full, protoRel])
				for (const s of m[1] ? [m[1].toLowerCase()] : ['https:', 'http:'])
					for (const f of partial(head, s, m[2])) alts.push(['^=', f]);
			return;
		}
		const schemes = ['https://', 'http://'].filter((s) => s.includes(low));
		// V inside the head of the proxy form would find every proxied URL:
		// "http" is in the URL it stands for only where that names its scheme
		if (schemes.length < 2) {
			if (full.toLowerCase().includes(low)) not.push(full);
			for (const s of schemes) for (const t of codec.tokenPrefixes(s)) alts.push(['^=', full + t]);
		}
		if (`${protoRel}https:`.toLowerCase().includes(low) || `${protoRel}http:`.toLowerCase().includes(low)) not.push(protoRel);
		if (own && straddles(own, low)) {
			// (the path itself is still searched, after a separator)
			not.push(`${own}/`);
			for (const sep of '/=-_?#&.') if (!straddles(own, sep + low)) alts.push(['^=', `${own}/`, '*=', sep + v]);
		}
		for (const { token, path } of hidden(v)) alts.push(['^=', full + token + path], ['^=', protoRel + token + path]);
	}

	function ends(v, low, own, origin, alts, not) {
		if (/^(?:https?:)?\/\/[^/?#]/i.test(v)) {
			exact(v, '=', own, origin, alts);
			return;
		}
		// `$="site.com/a"` must not find the path form of `/a`
		const head = own && `${own}/`.toLowerCase();
		for (let i = 0; head && i < own.length; i++)
			if (low.startsWith(head.slice(i))) {
				not.push(`${own}/`);
				break;
			}
		for (const { token, path } of hidden(v)) if (path) alts.push(['=', full + token + path], ['=', protoRel + token + path]);
		// a link to an origin, written without the '/' its proxy form has
		if (!codec.obfuscated && /^\.?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i.test(v)) alts.push(['$=', `${v}/`, '^=', full]);
	}

	/** one attribute selector, translated; null when it stays as written */
	function attribute(m, base) {
		const name = cssUnescape(m[2]).toLowerCase();
		if (!NAMES.has(name)) return null;
		const v = cssUnescape(m[4] === undefined ? m[5] : m[4].slice(1, -1));
		if (v === '') return null;
		const op = m[3];
		const flag = m[6]?.toLowerCase();
		const low = flag === 'i' ? v.toLowerCase() : v;
		const u = parse(base);
		const origin = u && /^https?:$/.test(u.protocol) ? u.origin : '';
		const own = origin && prefix + codec.token(origin);
		const alts = [];
		const not = [];
		if (op === '=' || op === '~=') exact(v, op, own, origin, alts);
		else if (op === '^=') starts(v, low, own, origin, alts, not);
		else if (op === '*=') contains(v, low, own, origin, alts, not);
		else if (op === '$=') ends(v, low, own, origin, alts, not);
		else {
			exact(v, '=', own, origin, alts);
			starts(`${v}-`, `${low}-`, own, origin, alts, []);
		}
		const attr = (o, value) => `[${m[1]}${m[2]}${o}${cssString(value)}${flag ? ` ${flag}` : ''}]`;
		const list = alts.filter((a) => a[1] !== null).map((a) => (a[2] ? `${attr(a[0], a[1])}:where(${attr(a[2], a[3])})` : attr(a[0], a[1])));
		if (!list.length && !not.length) return null;
		const first = not.length ? `${m[0]}:where(:not(${not.map((p) => attr('^=', p)).join(', ')}))` : m[0];
		return list.length ? `:is(${first}, ${list.join(', ')})` : first;
	}

	// what translate() writes, as it wrote it or as CSSOM serialises it
	const A = String.raw`\[(?:[^\]"'\\]|\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')*\]`;
	const WHERE = String.raw`:where\((?::not\()?(?:${A}(?:, )?)+\)?\)`;
	const TRANSLATED = new RegExp(
		String.raw`:is\((${A})(?:${WHERE})?((?:, ${A}(?:${WHERE})?)+)\)|(${A}):where\(:not\(((?:${A}(?:, )?)+)\)\)`,
		'g',
	);
	const ALTERNATIVE = new RegExp(String.raw`, ${A}(?:${WHERE})?`, 'g');

	return {
		/**
		 * `selector` (or CSS text holding attribute selectors) as the DOM has
		 * to be asked; the same string when nothing in it needs translating
		 * @param {string} selector
		 * @param {string | (() => string)} base the document's real base URL
		 */
		translate(selector, base) {
			if (selector.indexOf('[') === -1 || (selector.indexOf('\\') === -1 && !ATTRIBUTE_HINT.test(selector))) return selector;
			const at = typeof base === 'function' ? base() : base;
			const key = `${at}\n${selector}`;
			let out = cache.get(key);
			if (out !== undefined) return out;
			out = '';
			let done = 0;
			SCAN.lastIndex = 0;
			for (let s; (s = SCAN.exec(selector)); ) {
				if (s[0] !== '[') continue;
				ATTRIBUTE.lastIndex = s.index;
				const m = ATTRIBUTE.exec(selector);
				if (!m) continue;
				SCAN.lastIndex = ATTRIBUTE.lastIndex;
				const r = attribute(m, at);
				if (r === null) continue;
				out += selector.slice(done, s.index) + r;
				done = SCAN.lastIndex;
			}
			out = done === 0 ? selector : out + selector.slice(done);
			if (cache.size > 512) cache.clear();
			cache.set(key, out);
			return out;
		},
		/** text the page reads back (selectorText, cssText, a style's text) without the translations */
		untranslate(text) {
			// (checked first: this runs over whole documents' markup)
			if (text.indexOf(prefix) === -1 || (text.indexOf(':is([') === -1 && text.indexOf(':where(:not([') === -1)) return text;
			return text.replace(TRANSLATED, (m, first, alts, alone, not) => {
				if (first === undefined) return not.includes(prefix) ? alone : m;
				return alts.match(ALTERNATIVE).every((a) => a.includes(prefix)) ? first : m;
			});
		},
	};
}
