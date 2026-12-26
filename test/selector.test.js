// URL attribute selectors against the proxy forms: what each selects from the
// attributes as the DOM holds them must be what the page's own selects from the
// attributes as written.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { css } from '../src/shared/html.js';
import { createRewriter } from '../src/shared/rewrite.js';
import { createCodec } from '../src/shared/url.js';

/** enough of selector matching for attribute selectors, :is(), :where(), :not(): [matches, specificity] */
function evaluate(selector, attrs) {
	let i = 0;
	const list = () => {
		const all = [compound()];
		while (selector[i] === ',') {
			i++;
			while (selector[i] === ' ') i++;
			all.push(compound());
		}
		return [all.some((c) => c[0]), Math.max(...all.map((c) => c[1]))];
	};
	const compound = () => {
		let ok = true;
		let specificity = 0;
		while (i < selector.length && selector[i] !== ',' && selector[i] !== ')') {
			const fn = /^:(is|where|not)\(/.exec(selector.slice(i));
			if (fn) {
				i += fn[0].length;
				const [m, s] = list();
				assert.equal(selector[i++], ')', selector);
				ok &&= fn[1] === 'not' ? !m : m;
				if (fn[1] !== 'where') specificity += s;
				continue;
			}
			const a = /^\[([-\w]+)([~|^$*]?=)"((?:[^"\\]|\\.)*)"( [is])?\]/.exec(selector.slice(i));
			assert.ok(a, `not a selector: ${selector.slice(i)}`);
			i += a[0].length;
			specificity++;
			const [, name, op, raw, flag] = a;
			let want = raw.replace(/\\(.)/g, '$1');
			let have = attrs[name];
			if (have === undefined) {
				ok = false;
				continue;
			}
			if (flag === ' i') [want, have] = [want.toLowerCase(), have.toLowerCase()];
			ok &&= {
				'=': () => have === want,
				'^=': () => have.startsWith(want),
				'$=': () => have.endsWith(want),
				'*=': () => have.includes(want),
				'~=': () => have.split(/\s+/).includes(want),
				'|=': () => have === want || have.startsWith(`${want}-`),
			}[op]();
		}
		return [ok, specificity];
	};
	return list();
}

const written = [
	'/', '/login', '/login/x', '/login-2', '/docs/a', '/static/i.png', '/x?u=https://site.example/', 'rel.html', '#top', 'mailto:a@b.example',
	'https://site.example/login', 'http://other.example/x', 'https://other.example/', 'https://js.stripe.com/v3/', 'https://js.stripe.com/v3',
	'https://js.stripe.company.example/', '//cdn.example/lib.js', 'https://www.youtube.com/embed/abc', 'https://twitter.com/intent/tweet',
	'https://docs.site.example/docs', 'https://ex.example:8443/p%20q',
];
const selectors = [
	'[href="/login"]', '[href="/LOGIN" i]', '[href="/x?u=https://site.example/"]', '[href^="/"]', '[href^="//"]', '[href^="/d"]', '[href^="/docs"]',
	'[href^="/static/"]', '[href^="h"]', '[href^="http"]', '[href^="http:"]', '[href^="https"]', '[href^="https:"]', '[href^="https://"]',
	'[href^="http://"]', '[href^="https://js.stripe.com/v3"]', '[href^="https://js.stripe.com"]', '[href^="https://js.str"]',
	'[href^="https://ex.example:8443/p"]', '[href="https://site.example/login"]', '[href="https://other.example"]', '[href="//cdn.example/lib.js"]',
	'[href^="//cdn.example"]', '[href*="//cdn.example/"]', '[href*="//twitter.com/"]', '[href*="https://www.youtube.com/embed"]',
	'[href*="youtube.com/embed"]', '[href*="youtube.com"]', '[href*="twitter.com/"]', '[href*="/docs"]', '[href*="docs"]', '[href*="http"]',
	'[href*="http:"]', '[href*="localhost"]', '[href$="/login"]', '[href$=".js"]', '[href$="/v3"]', '[href$="//cdn.example/lib.js"]',
	'[href|="/login"]', '[href~="/login"]', ':not([href^="http"])', ':not([href="/login"])', ':is([href^="/docs"], [href="/login"])',
];
// what only a readable token can answer: a host name cut short or a subdomain
const plainOnly = ['[href*="site.example"]', '[href*="//twitter"]', '[href*="stripe.com/v3"]', '[href$="stripe.company.example/"]'];
// absolute URLs gain a path when serialised
const asWritten = (selector, v) => (selector === '[href="https://other.example"]' && v === 'https://other.example/' ? 'https://other.example' : v);

for (const [kind, origin] of [['plain', 'http://localhost:8080'], ['xor', 'http://localhost:8080'], ['plain', 'https://proxy.example'], ['xor', 'https://proxy.example']]) {
	const codec = createCodec({ prefix: '/dynamo/~/', origin, codec: kind });
	const rw = createRewriter(codec);
	test(`${kind} codec on ${origin}: selectors match as on the real site`, () => {
		for (const base of ['https://site.example/app/page', 'https://docs.site.example/']) {
			const dom = written.map((v) => rw.nav(v, base, 'a') ?? v);
			for (const selector of kind === 'plain' ? [...selectors, ...plainOnly] : selectors) {
				const translated = rw.select(selector, base);
				written.forEach((v, n) => {
					const [want, specificity] = evaluate(selector, { href: asWritten(selector, v) });
					const [got, specificityGot] = evaluate(translated, { href: dom[n] });
					assert.equal(got, want, `${selector} on ${v} (${dom[n]}), base ${base}\n${translated}`);
					assert.equal(specificityGot, specificity, translated);
				});
			}
		}
	});

	test(`${kind} codec on ${origin}: translations are taken back out of what the page reads`, () => {
		const base = 'https://site.example/';
		for (const selector of [...selectors, 'a.b > [src$=".com"]:hover']) assert.equal(rw.unselect(rw.select(selector, base)), selector);
	});
}

const codec = createCodec({ prefix: '/dynamo/~/', origin: 'http://localhost:8080' });
const rw = createRewriter(codec);
const base = 'https://site.example/';

test('a selector with nothing to translate is the same string', () => {
	for (const selector of [
		'div > a.x:hover',
		'[data-href="/login"]',
		'[title="[href=/x]"]',
		'[href]',
		'a[href="#top"]',
		'a[href="rel.html"]',
		'a[href^="mailto:"]',
		'a[href$=".pdf?x"]',
		// (invalid selectors must stay invalid)
		'a[href=/login]',
		'a[href="/login"',
		'\\[href="/x"]',
	])
		assert.equal(rw.select(selector, base), selector);
});

test('identifiers, escapes, namespaces and elements around the selector', () => {
	const own = '/dynamo/~/https:site.example';
	assert.equal(rw.select('a[href=login]', base), 'a[href=login]');
	assert.equal(rw.select('a[HREF = "\\2f x" s ]', base), `a:is([HREF = "\\2f x" s ], [HREF="${own}/x" s])`);
	assert.equal(rw.select('svg [*|href="/i.svg"]', base), `svg :is([*|href="/i.svg"], [*|href="${own}/i.svg"])`);
	assert.equal(rw.select('a:not([href="/a"]):has([src="/b"]) b', base), `a:not(:is([href="/a"], [href="${own}/a"])):has(:is([src="/b"], [src="${own}/b"])) b`);
});

test('style sheets have their selectors translated, not their strings or values', () => {
	const select = (s) => rw.select(s, base);
	const out = css('a[href="/x"]{color:red} @media print{[src^="/static/"]::after{content:"[href=\\"/x\\"]"}}', (u) => u, select);
	assert.equal(
		out,
		'a:is([href="/x"], [href="/dynamo/~/https:site.example/x"]){color:red} @media print{:is([src^="/static/"], [src^="/dynamo/~/https:site.example/static/"])::after{content:"[href=\\"/x\\"]"}}',
	);
	assert.equal(rw.unselect(out), 'a[href="/x"]{color:red} @media print{[src^="/static/"]::after{content:"[href=\\"/x\\"]"}}');
	const plain = '.a{grid-template-areas:"a";grid-template-columns:[full-start] 1fr}';
	assert.equal(css(plain, (u) => u, select), plain);
});

test('a <style> in a document is translated in full mode', () => {
	const r = createRewriter(codec, { full: true }).document(base);
	assert.equal(
		r.write('<style>a[href="/x"]{}</style>') + r.end(),
		'<style>a:is([href="/x"], [href="/dynamo/~/https:site.example/x"]){}</style>',
	);
});
