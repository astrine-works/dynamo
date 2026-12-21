import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodec } from '../src/shared/url.js';

const codec = createCodec({ prefix: '/dynamo/~/', origin: 'http://localhost:8080' });
const proxied = 'http://localhost:8080/dynamo/~/https:support.google.com/youtube?p=videoError&hl=en';

test('a proxied URL a page moved to the other scheme is still the same proxied URL', () => {
	// scripts that see http: in an https: page "fix" it before using it
	const upgraded = proxied.replace('http:', 'https:');
	assert.equal(codec.encode(upgraded), proxied, 'not encoded a second time');
	assert.equal(codec.decode(upgraded), 'https://support.google.com/youtube?p=videoError&hl=en');
	assert.equal(codec.isProxied(upgraded), true);
});

test('a real site is still encoded, even on the proxy host', () => {
	assert.equal(codec.encode('https://example.com/a?b#c'), 'http://localhost:8080/dynamo/~/https:example.com/a?b#c');
	assert.equal(codec.encode('https://localhost:8080/other'), 'http://localhost:8080/dynamo/~/https:localhost:8080/other');
	assert.equal(codec.decode('https://localhost:8080/other'), null);
});
