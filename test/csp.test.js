import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentPolicy, mayFrame } from '../src/shared/csp.js';

const CSP = 'Content-Security-Policy';
const framed = (headers, ancestors, self = 'https://bank.test') => mayFrame(documentPolicy(headers).framers, ancestors, self);

test('who may frame a document, as its headers have it', () => {
	const evil = ['https://evil.test'];
	const own = ['https://bank.test'];
	assert.equal(framed([], evil), true);
	assert.equal(framed([['X-Frame-Options', 'DENY']], own), false);
	assert.equal(framed([['x-frame-options', 'SameOrigin']], own), true);
	assert.equal(framed([['x-frame-options', 'SAMEORIGIN']], evil), false);
	assert.equal(framed([['x-frame-options', 'SAMEORIGIN, SAMEORIGIN']], own), true);
	assert.equal(framed([['x-frame-options', 'nonsense']], evil), true);
	// every ancestor counts, not the nearest alone
	assert.equal(framed([['x-frame-options', 'SAMEORIGIN']], [...own, ...evil]), false);
	// a policy's word goes before X-Frame-Options'
	assert.equal(framed([['x-frame-options', 'DENY'], [CSP, 'frame-ancestors https://evil.test']], evil), true);
	assert.equal(framed([['x-frame-options', 'DENY'], [CSP, "script-src 'self'"]], evil), false);
	// (nobody is framed at the top)
	assert.equal(framed([[CSP, "frame-ancestors 'none'"]], []), true);
	for (const [list, ancestor, want] of [
		["'none'", own[0], false],
		['', own[0], false],
		["'self'", own[0], true],
		['*', evil[0], true],
		['*', 'null', false],
		['https:', evil[0], true],
		['https:', 'http://evil.test', false],
		['http:', evil[0], true],
		['*.evil.test', 'https://a.b.evil.test', true],
		['*.evil.test', evil[0], false],
		['EVIL.test/path', evil[0], true],
		['evil.test', 'http://evil.test', false],
		['evil.test', 'https://evil.test:8443', false],
		['evil.test:*', 'https://evil.test:8443', true],
		['evil.test:8443', 'https://evil.test:8443', true],
		['http://evil.test:80', evil[0], true],
		['notevil.test', evil[0], false],
	])
		assert.equal(framed([[CSP, `default-src 'self'; Frame-Ancestors ${list}`]], [ancestor]), want, `${list} ${ancestor}`);
	// two policies: both have to let it
	assert.equal(framed([[CSP, 'frame-ancestors *, frame-ancestors https://x.test']], evil), false);
});

test('the sandbox a document asks for', () => {
	const flags = (v) => documentPolicy([[CSP, v]]).sandbox;
	assert.equal(flags("default-src 'none'"), null);
	assert.deepEqual([...flags('sandbox')], []);
	assert.deepEqual([...flags('sandbox Allow-Scripts allow-forms, sandbox allow-scripts')], ['allow-scripts']);
});
