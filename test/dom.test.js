// The DOM hooks, on a stand-in DOM that has just what installDom() touches.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installDom } from '../src/client/dom.js';
import { realm } from '../src/client/core.js';
import { createRewriter } from '../src/shared/rewrite.js';
import { createCodec } from '../src/shared/url.js';

const codec = createCodec({ prefix: '/dynamo/~/', origin: 'http://localhost:8080' });
const PAGE = 'https://site.example/app/';
const OWN = '/dynamo/~/https:site.example';

/**
 * a proxied window; `frames`: how deep it is below the proxied top frame
 */
function page(frames = 0) {
	const asked = [];
	const timers = [];
	const listeners = {};
	const attrs = new WeakMap();
	const of = (el) => attrs.get(el) ?? attrs.set(el, new Map()).get(el);
	class Node {}
	// what a native selector method is asked
	const ask = (s) => {
		asked.push(s);
		if (s.includes('>>>')) throw new SyntaxError(`'${s}' is not a valid selector.`);
		return null;
	};
	class Element extends Node {
		constructor(localName = 'div', values = {}) {
			super();
			this.localName = localName;
			this.isConnected = true;
			for (const [k, v] of Object.entries(values)) of(this).set(k, v);
		}
		getAttribute(n) {
			return of(this).get(n) ?? null;
		}
		setAttribute(n, v) {
			of(this).set(n, String(v));
		}
		removeAttribute(n) {
			of(this).delete(n);
		}
		querySelector(s) {
			return ask(s);
		}
		matches(s) {
			return ask(s);
		}
		closest(s) {
			return ask(s);
		}
	}
	class Document extends Node {
		querySelector(s) {
			return s === 'base[target]' ? (this.base ?? null) : ask(s);
		}
	}
	class DocumentFragment extends Node {
		querySelector(s) {
			return ask(s);
		}
	}
	// the attributes as the browser holds them, past any hook
	const native = Element.prototype.getAttribute;
	const getSet = (C, name, initial = '') => {
		const values = new WeakMap();
		Object.defineProperty(C.prototype, name, {
			get() {
				return values.get(this) ?? initial;
			},
			set(v) {
				values.set(this, v);
			},
			configurable: true,
			enumerable: true,
		});
	};
	const reflect = (C, name) =>
		Object.defineProperty(C.prototype, name, {
			get() {
				return this.getAttribute(name) ?? '';
			},
			set(v) {
				this.setAttribute(name, v);
			},
			configurable: true,
			enumerable: true,
		});
	class HTMLElement extends Element {
		click() {
			this.clicked = this.getAttribute('target');
		}
	}
	class HTMLFormElement extends HTMLElement {
		submit() {
			this.submitted = this.getAttribute('target');
		}
	}
	class HTMLScriptElement extends HTMLElement {}
	class HTMLLinkElement extends HTMLElement {}
	class HTMLIFrameElement extends HTMLElement {}
	class HTMLMetaElement extends HTMLElement {}
	class CharacterData extends Node {}
	class Attr extends Node {}
	class CSSStyleRule {}
	reflect(HTMLScriptElement, 'type');
	reflect(HTMLScriptElement, 'integrity');
	reflect(HTMLLinkElement, 'integrity');
	getSet(HTMLIFrameElement, 'contentWindow', null);
	getSet(CharacterData, 'data');
	getSet(Attr, 'ownerElement', null);
	getSet(CSSStyleRule, 'selectorText');

	const win = {
		Function: { prototype: { toString: Function.prototype.toString } },
		Object,
		Promise,
		Error,
		Node,
		Element,
		Document,
		DocumentFragment,
		HTMLElement,
		HTMLFormElement,
		HTMLScriptElement,
		HTMLLinkElement,
		HTMLIFrameElement,
		HTMLMetaElement,
		CharacterData,
		Attr,
		CSSStyleRule,
		document: new Document(),
		setTimeout: (fn) => timers.push(fn),
		addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
	};
	const top = frames === 0 ? win : { name: 'site' };
	const env = {
		win,
		h: realm(win),
		rw: createRewriter(codec),
		codec,
		isWindow: true,
		controlled: true,
		cfg: {},
		base: '/dynamo/',
		baseHref: () => PAGE,
		origin: () => 'https://site.example',
		blobIn: (v) => v,
		blobInAll: (v) => v,
		blobOut: (v) => v,
		blobOutAll: (v) => v,
		unwrap: (v) => v,
		isTop: () => frames === 0,
		topWin: () => top,
		realParent: () => (frames === 1 ? top : {}),
	};
	installDom(env);
	const element = (C, localName, values) => {
		const el = new C(localName, values);
		el.ownerDocument = win.document;
		return el;
	};
	const fire = (type, event) => {
		for (const fn of listeners[type]) fn(event);
	};
	const click = (el) => fire('click', { composedPath: () => [el] });
	const run = () => {
		for (const fn of timers.splice(0)) fn();
	};
	const raw = (el, name) => native.call(el, name);
	return { win, asked, element, fire, click, run, top, raw };
}

test('selector queries reach the DOM in proxy form, and errors quote the page', () => {
	const { win, asked, element } = page();
	const el = element(win.HTMLElement, 'div');
	for (const target of [el, win.document, new win.DocumentFragment()]) {
		asked.length = 0;
		target.querySelector('a[href="/x"]');
		assert.deepEqual(asked, [`a:is([href="/x"], [href="${OWN}/x"])`]);
	}
	asked.length = 0;
	el.matches('[src^="/s/"]');
	el.closest('a');
	assert.deepEqual(asked, [`:is([src^="/s/"], [src^="${OWN}/s/"])`, 'a']);
	assert.throws(() => el.querySelector('[href="/x"] >>> a'), { message: `'[href="/x"] >>> a' is not a valid selector.` });
});

test('selectorText reads and writes the selector the page means', () => {
	const rule = new (page().win.CSSStyleRule)();
	rule.selectorText = 'a[href="/x"]';
	assert.equal(rule.selectorText, 'a[href="/x"]');
});

test('a style sheet keeps no hash, whenever its rel is set', () => {
	const { win, element, raw } = page();
	const link = element(win.HTMLLinkElement, 'link');
	link.integrity = 'sha384-x';
	link.setAttribute('rel', 'stylesheet');
	assert.equal(raw(link, 'integrity'), null, 'never reaches the element');
	assert.equal(link.integrity, 'sha384-x');
});

test('script-created speculation rules are inert and read back as set', () => {
	const { win, element, raw } = page();
	for (const set of [(s) => s.setAttribute('type', 'speculationrules'), (s) => (s.type = 'SpeculationRules')]) {
		const script = element(win.HTMLScriptElement, 'script');
		set(script);
		assert.equal(raw(script, 'type'), 'text/dy-speculationrules');
		assert.equal(script.getAttribute('type'), 'speculationrules');
		assert.equal(script.type, 'speculationrules');
	}
});

test('_top and _parent in the proxied top frame stay in the frame, for the navigation only', () => {
	const { win, element, click, fire, run } = page();
	for (const t of ['_top', '_PARENT']) {
		const a = element(win.HTMLElement, 'a', { href: 'x', target: t });
		click(a);
		assert.equal(a.getAttribute('target'), '_self');
		run();
		assert.equal(a.getAttribute('target'), t);
	}
	win.document.base = element(win.HTMLElement, 'base', { target: '_top' });
	const plain = element(win.HTMLElement, 'a', { href: 'x' });
	click(plain);
	assert.equal(plain.getAttribute('target'), '_self');
	run();
	assert.equal(plain.getAttribute('target'), null);

	const form = element(win.HTMLFormElement, 'form', { target: '_top' });
	form.submit();
	assert.equal(form.submitted, '_self', 'submit() fires no event');
	const button = element(win.HTMLElement, 'button', { formtarget: '_top' });
	fire('submit', { target: form, submitter: button });
	assert.equal(button.getAttribute('formtarget'), '_self');

	const detached = element(win.HTMLElement, 'a', { href: 'x', target: '_top' });
	detached.isConnected = false;
	detached.click();
	assert.equal(detached.clicked, '_self');
});

test('deeper frames reach the proxied top frame, not the host page', () => {
	const child = page(1);
	const a = child.element(child.win.HTMLElement, 'a', { href: 'x', target: '_top' });
	child.click(a);
	assert.equal(a.getAttribute('target'), '_parent');

	const grandchild = page(2);
	const b = grandchild.element(grandchild.win.HTMLElement, 'a', { href: 'x', target: '_top' });
	grandchild.click(b);
	assert.equal(b.getAttribute('target'), grandchild.top.name);
	assert.notEqual(grandchild.top.name, 'site');
	grandchild.run();
	assert.equal(grandchild.top.name, 'site');
	assert.equal(b.getAttribute('target'), '_top');
});
