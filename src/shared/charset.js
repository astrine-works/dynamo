// Legacy CJK charsets in a script decoded byte for byte (x-user-defined: the
// byte 0x80+n is U+F780+n). Their second byte is often ASCII: Shift_JIS writes
// U+8868 as 0x95 0x5C, which the script rewriter would read as a backslash.
// Such a byte is stood in for by U+F700+byte while the script is rewritten.
//
//   const masked = maskTrail(text, charset);
//   let out = rewrite(masked);
//   if (masked !== text) out = unmaskTrail(out); // before the text is encoded

// a lead byte and its trail byte, whatever it is, so that a high trail byte is
// never taken for the next lead
const SJIS = /([\uf781-\uf79f\uf7e0-\uf7fc])([\x40-\x7e\uf780-\uf7fc])/g;
// (GB18030's four-byte sequences are lead, digit, lead, digit: taken whole)
const GB = /([\uf781-\uf7fe])([0-9][\uf781-\uf7fe][0-9]|[\x40-\x7e\uf780-\uf7fe])/g;
const BIG5 = /([\uf781-\uf7fe])([\x40-\x7e\uf780-\uf7fe])/g;

const PAIRS = new Map();
for (const [re, labels] of [
	[SJIS, 'shift_jis shift-jis sjis x-sjis ms_kanji ms932 windows-31j csshiftjis'],
	[GB, 'gbk x-gbk gb2312 gb_2312 gb_2312-80 gb18030 cp936 chinese csgb2312 csiso58gb231280 iso-ir-58'],
	[BIG5, 'big5 big5-hkscs cn-big5 csbig5 x-x-big5'],
])
	for (const label of labels.split(' ')) PAIRS.set(label, re);

/**
 * `text` with the ASCII-valued trail bytes of `charset` out of the way; the
 * same string when there are none, or the charset has none
 */
export function maskTrail(text, charset) {
	const pairs = charset && PAIRS.get(charset.trim().toLowerCase());
	if (!pairs) return text;
	return text.replace(pairs, (m, lead, trail) => (trail.length === 1 && trail < '\x80' ? lead + String.fromCharCode(0xf700 + trail.charCodeAt(0)) : m));
}

/** the trail bytes maskTrail() stood in for, back */
export function unmaskTrail(text) {
	return text.replace(/[\uf740-\uf77e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xf700));
}

// Scripts and stylesheets on their way through a rewriter, in the worker and in
// the server alike: decoded as the browser will read them, and written back in
// the same charset.

export const charsetOf = (contentType) => /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1].toLowerCase() ?? null;
export const isUtf8 = (cs) => cs === 'utf-8' || cs === 'utf8' || cs === 'unicode-1-1-utf-8';
/** a byte to a character and back: 0x80+n is U+F780+n */
export const bytesDecoder = /* @__PURE__ */ userDefined();
function userDefined() {
	try {
		return new TextDecoder('x-user-defined');
	} catch {
		// (Node before 24 has no such encoding; every browser does)
		const utf16 = new TextDecoder('utf-16le', { ignoreBOM: true });
		return {
			decode(bytes) {
				const units = new Uint16Array(bytes.length);
				for (let i = 0; i < bytes.length; i++) units[i] = bytes[i] < 0x80 ? bytes[i] : 0xf700 + bytes[i];
				return utf16.decode(units);
			},
		};
	}
}
export function encodeBytes(s) {
	const n = s.length;
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		const c = s.charCodeAt(i);
		out[i] = c < 0x80 ? c : c >= 0xf780 && c <= 0xf7ff ? c - 0xf700 : 0x3f;
	}
	return out;
}

// (pure: the page runtime imports this file for the masking alone)
const encoder = /* @__PURE__ */ new TextEncoder();
const decodeUtf8 = (bytes) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
function highBytesNotUtf8(bytes) {
	if (bytes.every((b) => b < 128)) return false;
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		return false;
	} catch {
		return true;
	}
}

/**
 * a script's bytes as text to rewrite. `text` is what the rewriter gets;
 * `write` turns its output back into bytes, or gives null when nothing changed
 * @param {string | null | undefined} documentCharset  of the page that asks, for a script that names none
 */
export function readScript(bytes, contentType, documentCharset) {
	const cs = charsetOf(contentType);
	const utf8 = cs === null ? !highBytesNotUtf8(bytes) : isUtf8(cs);
	const source = utf8 ? decodeUtf8(bytes) : bytesDecoder.decode(bytes);
	// a CJK trail byte can be `\` or `[`, which would hide what follows from
	// the rewriter
	const text = utf8 ? source : maskTrail(source, cs ?? documentCharset ?? '');
	return {
		text,
		/** @param {string} out  @param {boolean} [always]  the bytes even of an unchanged text */
		write(out, always) {
			if (out === text && !always) return null;
			if (text !== source) out = unmaskTrail(out);
			return utf8 ? encoder.encode(out) : encodeBytes(out);
		},
	};
}

/** the same for a stylesheet: url() and @import are ASCII, so any other charset is edited byte for byte */
export function readStyle(bytes, contentType) {
	const cs = charsetOf(contentType);
	const utf8 = cs === null || isUtf8(cs);
	const text = utf8 ? decodeUtf8(bytes) : bytesDecoder.decode(bytes);
	return {
		text,
		write: (out) => (out === text ? null : utf8 ? encoder.encode(out) : encodeBytes(out)),
	};
}
