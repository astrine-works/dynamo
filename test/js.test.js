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
	// a generator's own name is a binding like any other function's
	['function* top() {} top()', '$dy$n=$dy$top;function* $dy$top() {} $dy$top()'],
	['async function* location() {}', '$dy$n=$dy$loc$;async function* $dy$loc$() {}'],
	// a function's or a class's own name: renamed, with `$dy$n=` to put .name back
	['function location() {}', '$dy$n=$dy$loc$;function $dy$loc$() {}'],
	['a(); async function top() {}', 'a(); $dy$n=$dy$top;async function $dy$top() {}'],
	['a = b\nfunction top() {}', 'a = b\n$dy$n=$dy$top;function $dy$top() {}'],
	['export default function top() {}', '$dy$n=$dy$top;export default function $dy$top() {}'],
	['export function location() {}', '$dy$n=$dy$loc$;export function $dy$loc$() {}'],
	['var f = function top() {}', 'var f = $dy$n=function $dy$top() {}'],
	['g(function location() {}, async function top() {})', 'g($dy$n=function $dy$loc$() {}, $dy$n=async function $dy$top() {})'],
	['x = { a: function top() {} }', 'x = { a: $dy$n=function $dy$top() {} }'],
	['x = () => class location {}', 'x = () => $dy$n=class $dy$loc$ {}'],
	['x = `${function top() {}}`', 'x = `${$dy$n=function $dy$top() {}}`'],
	['return function top() {}', 'return $dy$n=function $dy$top() {}'],
	['if (a) return\nfunction top() {}', 'if (a) return\n$dy$n=$dy$top;function $dy$top() {}'],
	['(a ? b : function top() {})', '(a ? b : $dy$n=function $dy$top() {})'],
	// ... and where no assignment can stand, only renamed
	['class top {}', 'class $dy$top {}'],
	['a || function top() {}', 'a || function $dy$top() {}'],
	['a == function top() {}', 'a == function $dy$top() {}'],
	['if (a) function top() {}', 'if (a) function $dy$top() {}'],
	['l: function top() {}', 'l: function $dy$top() {}'],
	['switch (a) { case 1: function top() {} }', 'switch (a) { case 1: function $dy$top() {} }'],
	['a ? b : function top() {}', 'a ? b : function $dy$top() {}'],
	['typeof function top() {}', 'typeof function $dy$top() {}'],
	['a ?? function top() {}', 'a ?? function $dy$top() {}'],
	['a ? function top() {} : b', 'a ? $dy$n=function $dy$top() {} : b'],
	// calls to a local function or parameter with one of the names
	['function f(top) { g(); top(1); h(2, top(3)) }', 'function f($dy$top) { g(); $dy$top(1); h(2, $dy$top(3)) }'],
	['{ location(1) }', '{ $dy$loc$(1) }'],
	['class A { x = 1; top() {} location() {} }', 'class A { x = 1; top() {} location() {} }'],
	['x = { a, top() {}, location(b) {} }', 'x = { a, top() {}, location(b) {} }'],
	// * and names: a generator method, or a multiplication
	['x = { b: a * location }', 'x = { b: a * $dy$loc$ }'],
	['x = { a: 1, b: c * top, d }', 'x = { a: 1, b: c * $dy$top, d }'],
	['x = a ? b * top : c', 'x = a ? b * $dy$top : c'],
	['x = { a: yield* top }', 'x = { a: yield* $dy$top }'],
	['x = { a, *top() {}, async *location() {} }', 'x = { a, *top() {}, async *location() {} }'],
	['class A { a() {} *top() {} static *location() {} }', 'class A { a() {} *top() {} static *location() {} }'],
	// class fields with line breaks for semicolons
	['class A { a = f()\n top = 1\n location\n b }', 'class A { a = f()\n top = 1\n location\n b }'],
	['class A { m() { a = f()\n top = 1 } }', 'class A { m() { a = f()\n $dy$top = 1 } }'],
	['a = f()\nlocation = b', 'a = f()\n$dy$loc$ = b'],
	['class A { eval = 1; static eval = 2 }', 'class A { eval = 1; static eval = 2 }'],
	// delete removes the property as written
	['delete o.location', 'delete o.location'],
	['delete a.b[c].d(e).location, f.location', 'delete a.b[c].d(e).location, f.$dy$loc$'],
	['delete (o).eval; delete o?.x.top; delete w.postMessage', 'delete (o).eval; delete o?.x.top; delete w.postMessage'],
	['o.delete.location', 'o.delete.$dy$loc$'],
	['typeof o.location', 'typeof o.$dy$loc$'],
	// an async arrow's parameter
	['x = async top => top.y', 'x = async $dy$top => $dy$top.y'],
	['x = { a: async location => location, async top() {} }', 'x = { a: async $dy$loc$ => $dy$loc$, async top() {} }'],
	// a method named eval, after another member of its class
	['class A { a() {} eval(e) { return 1 } }', 'class A { a() {} eval(e) { return 1 } }'],
	['class A { x = 1; eval(e) {} }', 'class A { x = 1; eval(e) {} }'],
	['a(); eval(b)', 'a(); eval($dy$e(b)/*$dy$*/)'],
	['if (a) { b } eval(c)', 'if (a) { b } eval($dy$e(c)/*$dy$*/)'],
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

test('local bindings named location or top behave as written', () => {
	// each body runs as written, then rewritten in a realm where the real
	// names hold something else: a reference left unrenamed would read that
	const bodies = [
		'var a = 3, % = 5; return { b: a * %, c: [1].length * %, d: 2 * % + 1 }',
		'var % = [1, 2]; function* g() { yield { a: yield* % } } return [...g()]',
		'function* %() { yield 1 } return [...%()]',
		'function %(a) { return a * 2 } const r = [1, %(2)]; %(3); if (r) { %(4) } return [r, %(5)]',
		'var % = function () { return 2 }; %(); return %()',
		'function f(%) { g(); return %(2) } function g() {} return f((x) => x + 1)',
		'function f() {} class A { a = f()\n %\n b = 2 } return Object.keys(new A())',
		'class A { a() {} *%() { yield 4 } static *%() { yield 3 } } return [...A["%"](), ...new A()["%"]()]',
		'class A { a() { return 1 } eval(e) { return e } } return new A()["eval"](%)',
		'const o = { %: 1, a: { %: 3 } }; const w = () => o; return [delete o.a.%, delete w().%, Object.keys(o), Object.keys(o.a)]',
		'var % = 4, x = 1 ? 2 * % : 3 * %; return x',
	];
	for (const body of bodies)
		for (const name of ['location', 'top']) {
			const src = `(function () { ${body.replaceAll('%', name)}\n})()`;
			const native = vm.createContext({});
			vm.runInContext(`var ${name} = 7`, native);
			const want = JSON.stringify(vm.runInContext(src, native));
			const proxied = vm.createContext({});
			vm.runInContext(`var ${name} = "real", $dy$${name === 'location' ? 'loc$' : 'top'} = 7`, proxied);
			let got;
			try {
				got = JSON.stringify(vm.runInContext(rewriteJs(src), proxied));
			} catch (e) {
				got = String(e);
			}
			assert.equal(got, want, src);
		}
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

test('a line break after break/continue ends the statement: no label follows', () => {
	assert.equal(rewriteJs('for (;;) { if (x) continue\n top[k] = 1 }'), 'for (;;) { if (x) continue\n $dy$top[k] = 1 }');
	assert.equal(rewriteJs('for (;;) { break\n location.href = "x" }'), 'for (;;) { break\n $dy$loc$.href = "x" }');
	assert.equal(rewriteJs('for (;;) { continue /* a\nb */ top() }'), 'for (;;) { continue /* a\nb */ $dy$top() }');
	// a label on the same line is still a label
	assert.equal(rewriteJs('top: for (;;) { continue top }'), 'top: for (;;) { continue top }');
});

test('a line comment ends at any line terminator (CRLF files, bare \\r)', () => {
	assert.equal(rewriteJs('if (a) {\r\n    // here.\r\n    top = 1;\r\n}'), 'if (a) {\r\n    // here.\r\n    $dy$top = 1;\r\n}');
	assert.equal(rewriteJs('a;\r// c\rtop = 1;'), 'a;\r// c\r$dy$top = 1;');
	assert.equal(rewriteJs('a;\u2028// c\u2028location.href'), 'a;\u2028// c\u2028$dy$loc$.href');
	// a line comment that is the last thing in the file
	assert.equal(rewriteJs('top = 1; // end'), '$dy$top = 1; // end');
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
