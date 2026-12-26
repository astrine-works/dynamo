// The page runtime's storage, service worker, blob URL, code-from-string and
// stack hooks, installed in a V8 realm that has just enough of a browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { rewriteJs } from '../src/shared/js.js';

// the runtime's own code belongs to the realm it is installed in
const bundle = (
	await build({
		stdin: {
			contents: ['storage', 'net', 'blob', 'misc', 'core'].map((m) => `export * from './src/client/${m}.js';`).join('\n'),
			resolveDir: fileURLToPath(new URL('..', import.meta.url)),
		},
		bundle: true,
		write: false,
		format: 'iife',
		globalName: '__dy',
		logLevel: 'silent',
	})
).outputFiles[0].text;

// what the "browser" records: what reached its natives
const BROWSER = `
var window = globalThis, self = globalThis;
var log = { timers: [], workers: [], databases: [], worklets: [], cookiesPosted: [], stores: new Map(), directories: [], buckets: [] };
// (in a block: a global lexical class would hide what the runtime puts on window)
{
const need = (ok) => { if (!ok) throw new TypeError('Illegal invocation'); };
globalThis.addEventListener = () => {};
globalThis.setTimeout = function setTimeout(handler) { log.timers.push(handler); if (typeof handler === 'function') handler(); return 1; };
globalThis.setInterval = function setInterval(handler) { log.timers.push(handler); return 2; };
globalThis.postMessage = function postMessage(message) {};

const data = new WeakMap();
class Storage {
	getItem(key) { need(data.has(this)); if (!arguments.length) throw new TypeError('1 argument required'); return data.get(this).get(String(key)) ?? null; }
	setItem(key, value) { need(data.has(this)); if (arguments.length < 2) throw new TypeError('2 arguments required'); data.get(this).set(String(key), String(value)); }
	removeItem(key) { need(data.has(this)); data.get(this).delete(String(key)); }
	key(index) { need(data.has(this)); return [...data.get(this).keys()][index] ?? null; }
	clear() { need(data.has(this)); data.get(this).clear(); }
	get length() { need(data.has(this)); return data.get(this).size; }
}
const local = new Storage();
if (globalThis.shared) log.stores = globalThis.shared;
data.set(local, log.stores);
Object.defineProperty(globalThis, 'localStorage', { configurable: true, enumerable: true, get: () => local });

class Document {
	get cookie() { return 'proxy=1'; }
	set cookie(v) {}
}
globalThis.document = new Document();

class CookieStore extends EventTarget {
	get() {} getAll() {} set() {} delete() {}
}
class CookieChangeEvent extends Event {
	constructor(type, init) { super(type); this.changed = init.changed; this.deleted = init.deleted; }
}
globalThis.cookieStore = new CookieStore();

class IDBFactory {
	open(name) { log.databases.push(name); }
	deleteDatabase() {}
	databases() {}
}
class IDBDatabase { get name() { return ''; } }

class FileSystemHandle {
	#name;
	constructor(name) { this.#name = name; }
	get name() { return this.#name; }
}
class FileSystemDirectoryHandle extends FileSystemHandle {
	getDirectoryHandle(name) { log.directories.push(name); return Promise.resolve(new FileSystemDirectoryHandle(name)); }
}
class StorageManager { getDirectory() { return Promise.resolve(new FileSystemDirectoryHandle('')); } }
class StorageBucketManager {
	open(name) { if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) return Promise.reject(new TypeError('bad name')); if (!log.buckets.includes(name)) log.buckets.push(name); return Promise.resolve(); }
	keys() { return Promise.resolve([...log.buckets]); }
	delete() { return Promise.resolve(); }
}

class Worker { constructor(url, options = undefined) { log.workers.push({ url, options }); } }
class SharedWorker { constructor(url, options = undefined) { log.workers.push({ url, options }); } }
class Worklet { addModule(url) { log.worklets.push(url); return Promise.resolve(); } }

class HTMLMediaElement {
	#src = '';
	get src() { return this.#src; }
	set src(v) { this.#src = String(v); }
}
class HTMLAudioElement extends HTMLMediaElement {}
function Audio(src) { const a = new HTMLAudioElement(); return a; }
Audio.prototype = HTMLAudioElement.prototype;

class ServiceWorker extends EventTarget {
	get scriptURL() { need(false); } get state() { need(false); }
	get onstatechange() { need(false); } set onstatechange(v) { need(false); }
	get onerror() { need(false); } set onerror(v) { need(false); }
	postMessage() { need(false); }
}
class ServiceWorkerRegistration extends EventTarget {
	update() { need(false); } unregister() { need(false); } showNotification() { need(false); } getNotifications() { need(false); }
}
for (const p of ['scope', 'updateViaCache', 'installing', 'waiting', 'active', 'navigationPreload', 'pushManager', 'sync', 'onupdatefound'])
	Object.defineProperty(ServiceWorkerRegistration.prototype, p, { configurable: true, enumerable: true, get() { need(false); }, set(v) { need(false); } });
class ServiceWorkerContainer extends EventTarget {
	get controller() { need(false); } get ready() { need(false); }
	get oncontrollerchange() { need(false); } set oncontrollerchange(v) { need(false); }
	get onmessage() { need(false); } set onmessage(v) { need(false); }
	register() { need(false); } getRegistration() { need(false); } getRegistrations() { need(false); } startMessages() { need(false); }
}
class PushManager { getSubscription() { need(false); } permissionState() { need(false); } subscribe() { need(false); } }
class SyncManager { register() { need(false); } getTags() { need(false); } }
class NavigationPreloadManager { enable() { need(false); } getState() { need(false); } }
class Navigator { get serviceWorker() { return new ServiceWorkerContainer(); } }
globalThis.navigator = new Navigator();

class TrustedScript {
	#text;
	constructor(text) { this.#text = text; }
	toString() { return this.#text; }
}
globalThis.trustedTypes = { isScript: (x) => x instanceof TrustedScript };

class URL extends HostURL {
	static createObjectURL() {} static revokeObjectURL() {}
}
Object.assign(globalThis, { Storage, Document, CookieStore, CookieChangeEvent, IDBFactory, IDBDatabase, FileSystemHandle, FileSystemDirectoryHandle, StorageManager, StorageBucketManager, Worker, SharedWorker, Worklet, HTMLMediaElement, HTMLAudioElement, Audio, ServiceWorker, ServiceWorkerRegistration, ServiceWorkerContainer, PushManager, SyncManager, NavigationPreloadManager, Navigator, TrustedScript, URL });
}
`;

const PROXY = 'http://proxy.test';

/**
 * a realm with the runtime's `pieces` installed, at `href`
 * @param {object} [o] top: the URL of a cross-origin parent; worker: the name a worker starts with;
 *   store: what localStorage starts with; shared: the Map of another frame's, seen live
 */
function page(href, pieces, { top, worker, store, shared, before } = {}) {
	const ctx = vm.createContext({ HostURL: URL, URLSearchParams, EventTarget, Event, TextEncoder, crypto, shared });
	vm.runInContext(BROWSER, ctx);
	const win = vm.runInContext('window', ctx);
	const log = vm.runInContext('log', ctx);
	if (store) for (const [k, v] of store) log.stores.set(k, v);
	if (worker !== undefined) {
		let name = worker;
		Object.defineProperty(win, 'name', { configurable: true, enumerable: true, get: () => name, set: (v) => (name = v) });
	}
	if (before) vm.runInContext(before, ctx);
	const api = vm.runInContext(`${bundle}; __dy`, ctx);
	const origin = new URL(href).origin;
	const env = {
		win,
		h: api.realm(win),
		isWindow: worker === undefined,
		cfg: {},
		rw: { js: rewriteJs },
		nativeOrigin: PROXY,
		base: '/dy/',
		parent: null,
		swc: { postMessage: (m) => log.cookiesPosted.push(m) },
		send: (m) => !!log.cookiesPosted.push(m),
		origin: () => origin,
		href: () => href,
		baseHref: () => href,
		resolve: (u) => new URL(u, href),
		isTop: () => !top,
		realParent: () => (top ? { [api.KEY]: { origin: () => new URL(top).origin, isTop: () => true } } : win),
		sub: (u) => {
			const r = new URL(u, href);
			return r.protocol.startsWith('http') ? `${PROXY}/dy/${r.href}` : u;
		},
		unwrap: (u) => u.replace(`${PROXY}/dy/`, ''),
		codec: { full: `${PROXY}/dy/`, encode: (u) => `${PROXY}/dy/${u.href}` },
	};
	win[api.KEY] = env;
	if (worker === undefined) env.win.HTMLScriptElement = undefined;
	for (const piece of pieces) api[`install${piece}`](env);
	const run = (code) => vm.runInContext(code, ctx);
	return { run, env, log, win };
}

/** plain data out of the realm, for deepEqual */
const plain = (v) => JSON.parse(JSON.stringify(v));
const tick = () => new Promise((r) => setImmediate(r));

// (Firefox sends fetch(url, { keepalive: true }) past the service worker, but
// not the same request made first)
test('a keepalive fetch is handed to the browser as a request, in proxy form', () => {
	const { run } = page('https://a.example/', ['Net'], {
		before: `
			window.sent = [];
			window.fetch = function fetch(input, init) { sent.push([input, init]); return new Promise(() => {}); };
			window.Response = class { static error() {} get url() { return ''; } get type() { return 'basic'; } };
			window.Request = class {
				#url; #init;
				constructor(input, init = {}) { this.#url = this.raw = String(input); this.#init = init; }
				get url() { return this.#url; }
				get referrer() { return ''; }
				get mode() { return 'cors'; }
				get keepalive() { return !!this.#init.keepalive; }
			};
		`,
	});
	run(`fetch('/events', { method: 'POST', body: 'x', keepalive: true }); fetch('/plain', { method: 'POST' });`);
	assert.equal(run('sent[0][0] instanceof Request && sent[0][1] === undefined && sent[0][0].keepalive'), true);
	assert.equal(run('sent[0][0].raw'), `${PROXY}/dy/https://a.example/events`);
	assert.equal(run('typeof sent[1][0] === "string" && sent[1][1].method'), 'POST');
});

test('Storage.prototype works on the wrapper, partitioned, patched or not', () => {
	const a = page('https://a.example/', ['Storage']);
	a.run(`
		Storage.prototype.setItem.call(localStorage, 'k', 'v');
		var seen = [];
		const set = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key, value) { seen.push(key); return set.call(this, key, value + '!') };
		localStorage.setItem('p', 'q');
		localStorage.named = 'n';
	`);
	assert.equal(a.run(`Storage.prototype.getItem.call(localStorage, 'k')`), 'v');
	assert.equal(a.run(`localStorage.getItem('p')`), 'q!');
	// a named item is not a setItem call
	assert.deepEqual(plain(a.run('seen')), ['p']);
	assert.equal(a.run(`Object.getOwnPropertyDescriptor(Storage.prototype, 'length').get.call(localStorage)`), 3);
	assert.deepEqual([...a.log.stores.keys()], ['https://a.example\u0001k', 'https://a.example\u0001p', 'https://a.example\u0001named']);
	const b = page('https://b.example/', ['Storage'], { store: a.log.stores });
	assert.equal(b.run(`localStorage.getItem('k')`), null);
	b.run('localStorage.clear()');
	assert.equal(b.log.stores.size, 3);
	// the natives' own refusals stay
	assert.throws(() => a.run(`localStorage.getItem()`), /1 argument required/);
	assert.throws(() => a.run(`Storage.prototype.getItem.call({}, 'k')`), /Illegal invocation/);
});

test('a patched Storage.prototype never sees the cookie mirror', () => {
	const a = page('https://a.example/', ['Storage']);
	a.run(`
		var seen = [];
		Storage.prototype.getItem = Storage.prototype.setItem = function (key) { seen.push(key); return null };
		document.cookie = 'a=1';
		document.cookie;
	`);
	assert.deepEqual(plain(a.run('seen')), []);
});

test('frames told of one cookie change mirror it once', () => {
	const a = page('https://a.example/', ['Storage']);
	const b = page('https://a.example/', ['Storage'], { shared: a.log.stores });
	const written = [];
	const set = a.log.stores.set;
	a.log.stores.set = function (k, v) {
		written.push(k);
		return set.call(this, k, v);
	};
	const change = (frame, value, v) => {
		const { cookies } = frame.env;
		cookies.load([{ name: 'n', value, domain: 'a.example', hostOnly: true, path: '/', expires: null, secure: false, httpOnly: false, sameSite: 'lax' }], v);
		cookies.save();
	};
	change(a, '1', 1);
	assert.equal(written.length, 2); // the list and its version
	change(b, '1', 1);
	assert.equal(written.length, 2);
	assert.equal(b.run('document.cookie'), 'n=1');
	// a version alone (an HttpOnly cookie changed): the list stays
	change(a, '1', 2);
	change(b, '1', 2);
	assert.equal(written.length, 3);
	// a change that arrives late does not replace a newer one
	change(a, '2', 3);
	change(b, '1', 2);
	assert.equal(written.length, 5);
	assert.equal(b.run('document.cookie'), 'n=2');
});

test('cookieStore reads and writes the jar document.cookie does', async () => {
	const a = page('https://www.a.example/dir/page', ['Storage']);
	a.env.cookies.jar.set('secret=s; Secure; HttpOnly', 'https://www.a.example/', {});
	a.env.cookies.jar.set('other=o', 'https://b.example/', {});
	a.run(`var events = []; cookieStore.addEventListener('change', (e) => events.push({ changed: e.changed.map((c) => c.name), deleted: e.deleted.map((c) => c.name) }))`);
	a.run(`document.cookie = 'fromDocument=1; path=/'`);
	await a.run(`cookieStore.set('fromStore', '2')`);
	await a.run(`cookieStore.set({ name: 'wide', value: '3', domain: 'a.example', expires: Date.now() + 1e6 })`);
	assert.equal(a.run('document.cookie'), 'fromDocument=1; fromStore=2; wide=3');
	assert.deepEqual(plain(await a.run(`cookieStore.getAll()`)).map((c) => [c.name, c.value, c.domain]), [
		['fromDocument', '1', null],
		['fromStore', '2', null],
		['wide', '3', 'a.example'],
	]);
	assert.equal((await a.run(`cookieStore.get('fromDocument')`)).value, '1');
	assert.equal(await a.run(`cookieStore.get('secret')`), null);
	await a.run(`cookieStore.delete('fromStore')`);
	assert.equal(await a.run(`cookieStore.get({ name: 'fromStore' })`), null);
	await tick();
	await tick();
	assert.deepEqual(plain(a.run('events')), [
		{ changed: ['fromDocument'], deleted: [] },
		{ changed: ['fromStore'], deleted: [] },
		{ changed: ['wide'], deleted: [] },
		{ changed: [], deleted: ['fromStore'] },
	]);
	// the worker's jar is told of every write
	assert.equal(a.log.cookiesPosted.length, 4);
	await assert.rejects(a.run(`cookieStore.set('a;b', '1')`), { name: 'TypeError' });
	await assert.rejects(a.run(`cookieStore.set({ name: 'x', value: '1', domain: 'b.example' })`), { name: 'TypeError' });
	await assert.rejects(a.run(`cookieStore.get()`), { name: 'TypeError' });
});

test('OPFS and storage buckets are partitioned by origin', async () => {
	const a = page('https://a.example/', ['Storage']);
	const b = page('https://b.example/', ['Storage']);
	const rootA = await a.run('new StorageManager().getDirectory()');
	await b.run('new StorageManager().getDirectory()');
	assert.equal(rootA.name, '');
	assert.equal(a.log.directories.length, 1);
	assert.notEqual(a.log.directories[0], b.log.directories[0]);

	await a.run(`new StorageBucketManager().open('inbox')`);
	await b.run(`new StorageBucketManager().open('inbox')`);
	assert.notEqual(a.log.buckets[0], b.log.buckets[0]);
	assert.match(a.log.buckets[0], /inbox$/);
	b.log.buckets.push(a.log.buckets[0]);
	assert.deepEqual(plain(await b.run('new StorageBucketManager().keys()')), ['inbox']);
	await assert.rejects(a.run(`new StorageBucketManager().open('_no')`), { name: 'TypeError' });
});

test("a cross-site frame's workers use its partition", () => {
	const frame = page('https://a.example/', ['Net', 'Blob', 'Storage'], { top: 'https://top.example/' });
	frame.run(`new IDBFactory().open('db'); new Worker('/w.js', { type: 'module', name: 'mine' }); new SharedWorker('/s.js', 'shared')`);
	const [dedicated, shared] = frame.log.workers;
	assert.equal(dedicated.options.type, 'module');
	for (const [{ options }, given] of [
		[dedicated, 'mine'],
		[shared, 'shared'],
	]) {
		const worker = page('https://a.example/w.js', ['Net', 'Blob', 'Storage'], { worker: options.name });
		assert.equal(worker.run('name'), given);
		worker.run(`new IDBFactory().open('db'); new Worker('/nested.js')`);
		assert.deepEqual(plain(worker.log.databases), plain(frame.log.databases));
		// nested workers too
		const nested = page('https://a.example/nested.js', ['Net', 'Blob', 'Storage'], { worker: worker.log.workers[0].options.name });
		nested.run(`new IDBFactory().open('db')`);
		assert.deepEqual(plain(nested.log.databases), plain(frame.log.databases));
	}
	// a first-party page's workers are started as asked
	const own = page('https://a.example/', ['Net', 'Blob', 'Storage']);
	own.run(`new Worker('/w.js'); new IDBFactory().open('db')`);
	assert.equal(own.log.workers[0].options, undefined);
	assert.notDeepEqual(plain(own.log.databases), plain(frame.log.databases));
});

test("another navigator's serviceWorker does not give up a real container", () => {
	const a = page('https://a.example/', ['Net']);
	// (a child frame's navigator, say: not this realm's Navigator instance)
	assert.equal(a.run(`Object.getOwnPropertyDescriptor(Navigator.prototype, 'serviceWorker').get.call({}) === navigator.serviceWorker`), true);
});

test('a registered service worker is ready, with no push subscription', async () => {
	const a = page('https://a.example/app/', ['Net']);
	a.run(`var sw = navigator.serviceWorker; var ready = 'pending'; sw.ready.then((r) => (ready = r)); sw.register('/elsewhere/sw.js')`);
	await tick();
	assert.equal(a.run('ready'), 'pending'); // its scope does not cover the page
	await a.run(`
		(async () => {
			const registration = await sw.register('/sw.js');
			const r = await sw.ready;
			const out = [r === registration, r.scope, r.active.scriptURL, r.active.state, r.installing, r.waiting, sw.controller];
			r.addEventListener('updatefound', () => {});
			r.onupdatefound = () => {};
			sw.addEventListener('controllerchange', () => {});
			sw.onmessage = () => {};
			sw.startMessages();
			r.active.addEventListener('statechange', () => {});
			r.active.postMessage({ type: 'SKIP_WAITING' }, []);
			out.push(await r.pushManager.getSubscription(), await r.pushManager.permissionState(), await r.sync.getTags(), (await r.navigationPreload.getState()).enabled);
			out.push(await r.pushManager.subscribe().catch((e) => e.name), (await r.update()) === r, await sw.getRegistration() === r);
			out.push(await r.unregister(), (await sw.getRegistrations()).length);
			return out;
		})().then((out) => (globalThis.out = out))
	`);
	assert.deepEqual(plain(a.run('out')), [true, 'https://a.example/', 'https://a.example/sw.js', 'activated', null, null, null, null, 'denied', [], false, 'NotAllowedError', true, true, true, 1]);
});

test('new Audio and addModule take the page\'s blob URLs', () => {
	const a = page('https://a.example/', ['Net', 'Blob']);
	const id = '01234567-89ab-cdef-0123-456789abcdef';
	a.run(`var audio = new Audio('blob:https://a.example/${id}'); new Worklet().addModule('blob:https://a.example/${id}')`);
	assert.equal(a.log.worklets[0], `blob:${PROXY}/${id}`);
	assert.equal(a.run('audio.src'), `blob:https://a.example/${id}`);
	assert.equal(a.run('audio instanceof HTMLAudioElement && HTMLAudioElement.prototype.constructor === HTMLAudioElement'), true);
});

test('timers rewrite every form of source', () => {
	const a = page('https://a.example/', ['Misc'], { worker: '' });
	a.run(`
		setTimeout(new TrustedScript('a(location)'));
		setInterval({ toString: () => 'b(location)' });
		setTimeout('c(location)', 1);
		setTimeout(() => {});
	`);
	assert.deepEqual(plain(a.log.timers.slice(0, 3)), ['a(location)', 'b(location)', 'c(location)'].map((s) => rewriteJs(s)));
	assert.equal(typeof a.log.timers[3], 'function');
});

test('Error.prepareStackTrace is the page\'s own, and chains', () => {
	const a = page('https://a.example/', ['Misc'], { worker: '' });
	assert.deepEqual(plain(a.run(`[typeof Error.prepareStackTrace, 'prepareStackTrace' in Error, Object.getOwnPropertyNames(Error).includes('prepareStackTrace'), typeof TypeError.prepareStackTrace]`)), ['undefined', false, false, 'undefined']);
	const got = a.run(`
		const prev = Error.prepareStackTrace;
		const mine = (e, s) => prev ? prev(e, s) : 'mine: ' + e.message;
		Error.prepareStackTrace = mine;
		const out = [new Error('x').stack, new TypeError('y').stack, Error.prepareStackTrace === mine];
		delete Error.prepareStackTrace;
		out.push(typeof Error.prepareStackTrace, new Error('z') instanceof Error, new RangeError().constructor === RangeError, Object.getPrototypeOf(RangeError) === Error, new Error().constructor === Error);
		class Sub extends Error {}
		out.push(new Sub('s') instanceof Sub, new Sub('s').stack.startsWith('Error: s\\n    at '));
		out
	`);
	assert.deepEqual(plain(got), ['mine: x', 'mine: y', true, 'undefined', true, true, true, true, true, true]);
});
