import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRewriter } from '../src/shared/rewrite.js';
import { createCodec } from '../src/shared/url.js';

const codec = createCodec({ prefix: '/dy/~/', origin: 'http://proxy.test' });
const rw = createRewriter(codec, {
	inject: (url) => `<script src="/dy/c.js" data-u="${url}"></script>`,
});
const doc = (html, url = 'https://ex.com/a/b.html') => {
	const r = rw.document(url);
	return r.write(html) + r.end();
};
// the same document fed one character at a time
const trickle = (html, url = 'https://ex.com/a/b.html') => {
	const r = rw.document(url);
	let out = '';
	for (const ch of html) out += r.write(ch);
	return out + r.end();
};

test('codec', () => {
	assert.equal(codec.encode('https://ex.com/a?b#c'), 'http://proxy.test/dy/~/https:ex.com/a?b#c');
	assert.equal(codec.decode('http://proxy.test/dy/~/http:a.b:81/x?y'), 'http://a.b:81/x?y');
	assert.equal(codec.decode('/dy/~/https:ex.com'), 'https://ex.com/');
	assert.equal(codec.decode('/dy/~/images/x.png'), null);
	assert.equal(codec.encode('data:text/plain,hi'), 'data:text/plain,hi');
	const x = createCodec({ prefix: '/p/', origin: 'http://h', codec: 'xor' });
	const e = x.encode('https://secret.example/path');
	assert.ok(!e.includes('secret'));
	assert.equal(x.decode(e), 'https://secret.example/path');
});

test('navigation attributes', () => {
	const out = doc(
		'<!doctype html><html><head><title>t</title></head><body>' +
			'<a href="https://other.com/x?y=1&amp;z=2">a</a>' +
			'<a href="/root">b</a><a href="rel">c</a><a href="#f">d</a>' +
			"<a href='//cdn.com/p'>e</a><form action=/go method=get></form>" +
			'<iframe src="https://yt.com/embed"></iframe><img src="https://img.com/i.png">' +
			'<a href="javascript:location.href=1">j</a></body></html>',
	);
	assert.match(out, /<a href="http:\/\/proxy\.test\/dy\/~\/https:other\.com\/x\?y=1&amp;z=2">a/);
	assert.match(out, /<a href="\/dy\/~\/https:ex\.com\/root">b/);
	assert.match(out, /<a href="rel">c/);
	assert.match(out, /<a href="#f">d/);
	assert.match(out, /<a href="\/\/proxy\.test\/dy\/~\/https:cdn\.com\/p">e/);
	assert.match(out, /<form action="\/dy\/~\/https:ex\.com\/go" method=get>/);
	assert.match(out, /<iframe src="http:\/\/proxy\.test\/dy\/~\/https:yt\.com\/embed">/);
	assert.match(out, /<img src="https:\/\/img\.com\/i\.png">/); // untouched
	assert.match(out, /href="javascript:\$dy\$loc\$\.href=1"/);
});

test('injection point and scripts', () => {
	const out = doc(
		'<!DOCTYPE html><html><head><meta charset="utf-8"><title>x</title>' +
			'<script integrity="sha-1" src="a.js"></script><script>location.href</script>' +
			'<script type="application/json">{"location":1}</script></head></html>',
	);
	assert.ok(
		out.startsWith(
			'<!DOCTYPE html><html><head><meta charset="utf-8"><title>x</title><script src="/dy/c.js"',
		),
		out,
	);
	assert.match(out, /<script  src="a.js"><\/script><script>\$dy\$loc\$\.href<\/script>/);
	assert.match(out, /\{"location":1\}/);
});

test('handlers, refresh, csp, base', () => {
	const out = doc(
		'<head><base href="https://ex.com/sub/"><meta http-equiv="refresh" content="0; url=/next">' +
			'<meta http-equiv="Content-Security-Policy" content="default-src \'self\'"></head>' +
			'<body onload="if(top!=self)top.location=self.location"><a href="x">x</a></body>',
	);
	assert.match(out, /<base href="http:\/\/proxy\.test\/dy\/~\/https:ex\.com\/sub\/">/);
	assert.match(out, /content="0; url=\/dy\/~\/https:ex\.com\/next"/);
	assert.match(out, /http-equiv="Content-Security-Policy" content="">/);
	assert.match(out, /onload="if\(\$dy\$top!=self\)\$dy\$top\.\$dy\$loc\$=self\.\$dy\$loc\$"/);
});

test('streaming matches one-shot', () => {
	const html =
		'<!doctype html><head><script>var a = "</scr" + "ipt>"; location.href</script><style>a{}</style>' +
		'<!-- <a href="/c"> --></head><body><a href="/x" onclick="location=1">t</a>' +
		'<textarea><a href="/no"></textarea><iframe srcdoc="<a href=\'/s\'>s</a>"></iframe></body>';
	assert.equal(trickle(html), doc(html));
	const out = doc(html);
	assert.match(out, /<!-- <a href="\/c"> -->/); // comments untouched
	assert.match(out, /<textarea><a href="\/no"><\/textarea>/); // raw text untouched
	assert.match(out, /srcdoc="&lt;script|srcdoc="<script/);
});

test('unnav round trip', () => {
	const docOrigin = 'https://ex.com';
	for (const v of ['https://other.com/x', '/root?q', '//cdn.com/p', 'javascript:location.href=1']) {
		const n = rw.nav(v, 'https://ex.com/a/b.html');
		assert.equal(rw.unnav(n, docOrigin), v, v);
	}
});
