import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { CookieJar, site } from '../src/shared/cookie.js';

const names = (jar, url, opts) => jar.list(url, opts).map((c) => c.name).sort();

test('a cookie can not pass for a prefixed one, nor a plain origin’s for a Secure one', () => {
	const jar = new CookieJar();
	const secure = 'https://app.example.com/';
	for (const line of ['__HOST-sid=x', '__Host-sid=x; Secure; Path=/; Domain=example.com', '__secure-sid=x', '=__Host-sid=x', '__Secure-sid=x']) assert.equal(jar.set(line, secure), false, line);
	assert.equal(jar.header(secure), '');
	assert.equal(jar.set('__Host-sid=real; Secure; Path=/', secure), true);

	jar.set('login=real; Secure; Path=/', secure);
	// from the network between, over http:, for a wider domain or a longer path
	assert.equal(jar.set('login=fake; Domain=example.com', 'http://evil.example.com/'), false);
	assert.equal(jar.set('login=fake; Path=/account', 'http://app.example.com/'), false);
	assert.equal(jar.set('login=gone; Max-Age=0; Path=/', 'http://app.example.com/'), false);
	assert.equal(jar.header('https://app.example.com/account'), '__Host-sid=real; login=real');
	// (another site's, or another name, is no business of it)
	assert.equal(jar.set('other=1', 'http://app.example.com/'), true);
	assert.equal(jar.set('login=1', 'http://example.org/'), true);
});

test('site() is the registrable domain', () => {
	const cases = {
		'example.com': 'example.com',
		'a.b.example.com': 'example.com',
		'www.bbc.co.uk': 'bbc.co.uk',
		'co.uk': 'co.uk',
		'alice.github.io': 'alice.github.io',
		'x.alice.github.io': 'alice.github.io',
		// wildcard (*.ck) and exception (!www.ck) rules
		'a.b.foo.ck': 'b.foo.ck',
		'a.www.ck': 'www.ck',
		'a.city.kobe.jp': 'city.kobe.jp',
		'a.b.other.kobe.jp': 'b.other.kobe.jp',
		// IDN, as URL gives it
		[new URL('http://www.食狮.公司.cn').hostname]: new URL('http://食狮.公司.cn').hostname,
		'a.b.example.unlisted': 'example.unlisted',
		'www.example.co.uk.': 'example.co.uk.',
		localhost: 'localhost',
		'app.localhost': 'app.localhost',
		'192.168.1.10': '192.168.1.10',
		'[::1]': '[::1]',
	};
	for (const [host, want] of Object.entries(cases)) assert.equal(site(host), want, host);
});

test('Domain= a public suffix is refused', () => {
	const jar = new CookieJar();
	assert.equal(jar.set('a=1; Domain=co.uk', 'https://evil.co.uk/'), false);
	assert.equal(jar.set('b=1; Domain=.github.io', 'https://evil.github.io/'), false);
	assert.equal(jar.set('c=1; Domain=com', 'https://evil.com/'), false);
	assert.deepEqual(names(jar, 'https://bank.co.uk/'), []);
	assert.deepEqual(names(jar, 'https://victim.github.io/'), []);
	assert.equal(jar.set('d=1; Domain=evil.co.uk', 'https://www.evil.co.uk/'), true);
	assert.deepEqual(names(jar, 'https://evil.co.uk/'), ['d']);
	// the suffix's own host may name itself: the cookie stays there
	assert.equal(jar.set('e=1; Domain=github.io', 'https://github.io/'), true);
	assert.deepEqual(names(jar, 'https://github.io/'), ['e']);
	assert.deepEqual(names(jar, 'https://victim.github.io/'), []);
});

test('lax-post sends None, and fresh cookies with no SameSite', (t) => {
	mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
	t.after(() => mock.timers.reset());
	const jar = new CookieJar();
	const url = 'https://sso.example.com/';
	jar.set('none=1; SameSite=None; Secure', url);
	jar.set('unset=1', url);
	jar.set('lax=1; SameSite=Lax', url);
	jar.set('strict=1; SameSite=Strict', url);
	assert.deepEqual(names(jar, url, { sameSite: 'lax-post' }), ['none', 'unset']);
	assert.deepEqual(names(jar, url, { sameSite: 'none' }), ['none']);
	mock.timers.tick(119_000);
	jar.set('unset=1', url); // the same value: no younger
	assert.deepEqual(names(jar, url, { sameSite: 'lax-post' }), ['none', 'unset']);
	mock.timers.tick(2_000);
	assert.deepEqual(names(jar, url, { sameSite: 'lax-post' }), ['none']);
	jar.set('unset=2', url);
	assert.deepEqual(names(jar, url, { sameSite: 'lax-post' }), ['none', 'unset']);
});

test("script's share of a site is its cookies, never an HttpOnly one", () => {
	const jar = new CookieJar();
	jar.set('sid=s; HttpOnly', 'https://www.a.example/');
	jar.set('pref=1; Domain=a.example', 'https://www.a.example/');
	jar.set('api=2', 'https://api.a.example/');
	jar.set('other=3', 'https://b.example/');
	jar.set('co=4', 'https://a.co.uk/');
	assert.deepEqual(jar.scriptable('a.example').map((c) => c.name).sort(), ['api', 'pref']);
	assert.deepEqual(jar.scriptable('b.co.uk'), []);
});

test('oversized cookies and attributes', () => {
	const jar = new CookieJar();
	const url = 'https://example.com/a/b';
	assert.equal(jar.set(`n=${'v'.repeat(4095)}`, url), true);
	assert.equal(jar.set(`m=${'v'.repeat(4096)}`, url), false);
	assert.equal(jar.set(`u=${'é'.repeat(2048)}`, url), false); // bytes, not characters
	// an attribute past 1024 bytes is ignored, not the cookie
	assert.equal(jar.set(`p=1; Path=/${'x'.repeat(1024)}`, url), true);
	assert.equal(jar.list(url).find((c) => c.name === 'p').path, '/a');
});

test('a site is capped, least recently used and insecure cookies going first', (t) => {
	mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
	t.after(() => mock.timers.reset());
	const jar = new CookieJar();
	jar.set('other=1', 'https://elsewhere.org/');
	jar.set('neighbour=1', 'https://bob.github.io/');
	jar.set('secure=1; Secure', 'https://example.com/secure');
	jar.set('used=1', 'https://example.com/used');
	for (let i = 0; i < 178; i++) {
		mock.timers.tick(1);
		jar.set(`c${i}=1`, 'https://sub.example.com/');
	}
	assert.equal(jar.map.size, 182);
	mock.timers.tick(1);
	jar.header('https://example.com/used'); // touched: no longer the oldest
	jar.set('last=1', 'https://example.com/');
	const mine = jar.dump().filter((c) => c.domain.endsWith('example.com'));
	assert.equal(mine.length, 150);
	const left = new Set(jar.dump().map((c) => c.name));
	for (const name of ['other', 'neighbour', 'secure', 'used', 'last', 'c177']) assert.ok(left.has(name), name);
	assert.ok(!left.has('c0'));
});

test('a Domain that names the host itself still takes in its subdomains', () => {
	const jar = new CookieJar();
	jar.set('wide=1; Domain=example.com', 'https://example.com/');
	jar.set('own=1', 'https://example.com/');
	assert.equal(jar.header('https://api.example.com/'), 'wide=1');
	assert.equal(jar.set('__Host-a=1; Secure; Path=/; Domain=example.com', 'https://example.com/'), false);
});
