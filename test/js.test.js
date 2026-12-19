import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { rewriteJs, unrewriteJs } from '../src/shared/js.js';

const cases = [
	// [input, expected]
	['location.href', '$dy$loc$.href'],
	['window.location.href', 'window.$dy$loc$.href'],
	['a?.location', 'a?.$dy$loc$'],
	['document.location = "x"', 'document.$dy$loc$ = "x"'],
	['var o = {location: 1}', 'var o = {location: 1}'],
	['var o = {location}', 'var o = {location/*$dy$*/:$dy$loc$}'],
	['f({a, location})', 'f({a, location/*$dy$*/:$dy$loc$})'],
	['f(a, location, b)', 'f(a, $dy$loc$, b)'],
	['const {location} = window', 'const {$dy$loc$} = window'],
	['const {location: l} = window', 'const {$dy$loc$: l} = window'],
	['class A { location() {} get top() {} static location = 1 }', 'class A { location() {} get top() {} static location = 1 }'],
	['class A { m() { return location } }', 'class A { m() { return $dy$loc$ } }'],
	['({ location() {}, get location() {} })', '({ location() {}, get location() {} })'],
	['"location" + \'top\' + `eval`', '"location" + \'top\' + `eval`'],
	['`${location.href} and ${ {a: top} }`', '`${$dy$loc$.href} and ${ {a: $dy$top} }`'],
	['// location\n/* top */ x', '// location\n/* top */ x'],
	['x = /location/.test(y)', 'x = /location/.test(y)'],
	['x = a / location / 2', 'x = a / $dy$loc$ / 2'],
	['if (a) /top/.test(b)', 'if (a) /top/.test(b)'],
	['rect.top + style.top', 'rect.top + style.top'],
	['window.top === self.top', 'window.$dy$top === self.$dy$top'],
	['if (top !== self) top.location = self.location', 'if ($dy$top !== self) $dy$top.$dy$loc$ = self.$dy$loc$'],
	['parent.top.location', 'parent.$dy$top.$dy$loc$'],
	['eval("x")', 'eval($dy$e("x")/*$dy$*/)'],
	['eval(a, (b))', 'eval($dy$e(a, (b))/*$dy$*/)'],
	['(0, eval)("x")', '(0, $dy$eval)("x")'],
	['window.eval("x")', 'window.$dy$eval("x")'],
	['var e = eval', 'var e = $dy$eval'],
	['eval?.("x")', '$dy$eval?.("x")'],
	['x = import.meta.url', 'x = $dy$m(import.meta).url'],
	['import x from "y"; import("z")', 'import x from "y"; import("z")'],
	['a.import()', 'a.import()'],
	['x.#location', 'x.#location'],
	['typeof location', 'typeof $dy$loc$'],
	['function f(location) { return location.href }', 'function f($dy$loc$) { return $dy$loc$.href }'],
	['a = b ? {location} : c', 'a = b ? {location/*$dy$*/:$dy$loc$} : c'],
	['switch (a) { case 1: { location } }', 'switch (a) { case 1: { $dy$loc$ } }'],
	['x = {class: 1, b: {location}}', 'x = {class: 1, b: {location/*$dy$*/:$dy$loc$}}'],
	['a = () => { return top }', 'a = () => { return $dy$top }'],
	['a = b\n/location/g.exec(c)', 'a = b\n/$dy$loc$/g.exec(c)'],
	['x = {}/location', 'x = {}/$dy$loc$'],
	['x++ / location', 'x++ / $dy$loc$'],
	['a = "\\"location"; location', 'a = "\\"location"; $dy$loc$'],
	['x = [/[/]location/, location]', 'x = [/[/]location/, $dy$loc$]'],
	['nothing here', 'nothing here'],
];

test('rewrite cases', () => {
	for (const [input, expected] of cases) {
		assert.equal(rewriteJs(input), expected, `input: ${input}`);
	}
});

test('identity when nothing to do', () => {
	const src = 'var a = 1; function b() { return a * 2 }';
	assert.equal(rewriteJs(src), src);
});

test('unrewrite round-trips', () => {
	for (const [input] of cases) {
		// `a = b\n/location/g` lexes as division by design; skip ambiguous
		assert.equal(unrewriteJs(rewriteJs(input)), input, `input: ${input}`);
	}
});

test('rewritten code runs', () => {
	const fake = { href: 'https://real.example/' };
	const ctx = {
		$dy$loc$: fake,
		$dy$e: (x) => (typeof x === 'string' ? rewriteJs(x) : x),
		result: null,
	};
	ctx.$dy$eval = (x) => vm.runInContext(rewriteJs(String(x)), ctxObj);
	const ctxObj = vm.createContext(ctx);
	vm.runInContext(
		rewriteJs(`
		var local = 5;
		result = [location.href, eval("location.href + local"), (0, eval)("location.href")];
	`),
		ctxObj,
	);
	assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), [
		'https://real.example/',
		'https://real.example/5',
		'https://real.example/',
	]);
});

test('more contexts', () => {
	const more = [
		['f(a, eval("x"))', 'f(a, eval($dy$e("x")/*$dy$*/))'],
		['({eval(x) { return x }})', '({eval(x) { return x }})'],
		['class A { location = 1; top }', 'class A { location = 1; top }'],
		['eval(eval("a"))', 'eval($dy$e(eval($dy$e("a")/*$dy$*/))/*$dy$*/)'],
		['eval("location"); location', 'eval($dy$e("location")/*$dy$*/); $dy$loc$'],
		['x = `a${`b${location}`}c` + location', 'x = `a${`b${$dy$loc$}`}c` + $dy$loc$'],
		['x = {a: `${location}`}', 'x = {a: `${$dy$loc$}`}'],
		['return /top/', 'return /top/'],
		['a = b\n++c\n/location/', 'a = b\n++c\n/$dy$loc$/'],
		['location: for (;;) break location', 'location: for (;;) break location'],
		['x ? location : top', 'x ? $dy$loc$ : $dy$top'],
		['$location + top$ + _top', '$location + top$ + _top'],
	];
	for (const [input, expected] of more) assert.equal(rewriteJs(input), expected, `input: ${input}`);
});

test('postMessage', () => {
	const pm = [
		['parent.postMessage(x, "*")', 'parent[$dy$pm](x, "*")'],
		['a?.postMessage(1)', 'a?.[$dy$pm](1)'],
		['postMessage(1)', '$dy$post(1)'],
		['class W { postMessage(m) {} }', 'class W { postMessage(m) {} }'],
		['({postMessage(m) {}, postMessage: 1})', '({postMessage(m) {}, postMessage: 1})'],
		['"postMessage"', '"postMessage"'],
		['f(a, postMessage(x))', 'f(a, $dy$post(x))'],
	];
	for (const [input, expected] of pm) {
		assert.equal(rewriteJs(input), expected, input);
		assert.equal(unrewriteJs(rewriteJs(input)), input, input);
	}
});

test('computed access on window-likes', () => {
	const ck = [
		['window[key].href', 'window[$dy$k(key)/*$dy$k*/].href'],
		['document[k]', 'document[$dy$k(k)/*$dy$k*/]'],
		['window[0]', 'window[0]'],
		['window["foo"]', 'window["foo"]'],
		['window["location"]', 'window[$dy$k("location")/*$dy$k*/]'],
		['a.window[k]', 'a.window[k]'],
		['var document = 1', 'var document = 1'],
		['self[a[b]]', 'self[$dy$k(a[b])/*$dy$k*/]'],
	];
	for (const [input, expected] of ck) {
		assert.equal(rewriteJs(input), expected, input);
		assert.equal(unrewriteJs(rewriteJs(input)), input, input);
	}
});

test('dynamic import specifiers', () => {
	const cases = [
		['import(u)', 'import($dy$i(u)/*$dy$i*/)'],
		['import(a, { with: { type: "json" } })', 'import($dy$i(a)/*$dy$i*/, { with: { type: "json" } })'],
		['import(f(a, b), o)', 'import($dy$i(f(a, b))/*$dy$i*/, o)'],
		['import("./chunk.js")', 'import("./chunk.js")'],
		["import('blob:x')", "import($dy$i('blob:x')/*$dy$i*/)"],
		['class A { import() { return 1 } }', 'class A { import() { return 1 } }'],
		['({ import(x) {} })', '({ import(x) {} })'],
		['x.import(y)', 'x.import(y)'],
		['import()', 'import()'],
	];
	for (const [src, want] of cases) {
		assert.equal(rewriteJs(src), want, src);
		assert.equal(unrewriteJs(rewriteJs(src)), src, `${src} round-trips`);
	}
});

test('window-style .top', () => {
	const rw = [
		['if (b !== b.top) for (; b && b !== b.top; b = b.parent) {}', 'if (b !== b.$dy$top) for (; b && b !== b.$dy$top; b = b.parent) {}'],
		['x.top.location.href', 'x.$dy$top.$dy$loc$.href'],
		['a.top == b.top', 'a.$dy$top == b.$dy$top'],
		['e.source.top.document', 'e.source.$dy$top.document'],
	];
	const keep = ['rect.top < 5', 'style.top = "5px"', 'p.top != null', 'a.top === 0', 'r.top - s.top', 'o.top'];
	for (const [src, want] of rw) assert.equal(rewriteJs(src), want, src);
	for (const src of keep) assert.equal(rewriteJs(src), src, src);
});
