import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodec } from '../src/shared/url.js';
import { createRewriter } from '../src/shared/rewrite.js';
import { rewriteJs } from '../src/shared/js.js';

const codec = createCodec({ prefix: '/dynamo/~/', origin: 'http://localhost:8080' });
const rw = createRewriter(codec, { inject: () => '', full: true });
const P = 'http://localhost:8080/dynamo/~/';
const page = (html) => {
	const d = rw.document('https://site.example/app/', {});
	return d.write(html) + d.end();
};

test('an import map sends modules through the proxy', () => {
	const out = page(
		`<script type="importmap">{"imports":{"react":"https://cdn.example/react.js","local":"./local.js","pre/":"https://cdn.example/pre/"},"scopes":{"https://cdn.example/":{"dep":"https://other.example/dep.js"}},"integrity":{"https://cdn.example/react.js":"sha384-x"}}</script>`,
	);
	const map = JSON.parse(/<script type="importmap">(.*)<\/script>/s.exec(out)[1]);
	assert.equal(map.imports.react, `${P}https:cdn.example/react.js`);
	assert.equal(map.imports['pre/'], `${P}https:cdn.example/pre/`);
	assert.equal(map.imports.local, './local.js', 'a relative target resolves under the proxy by itself');
	assert.deepEqual(map.scopes, { [`${P}https:cdn.example/`]: { dep: `${P}https:other.example/dep.js` } });
	assert.equal(map.integrity, undefined, 'a hash of the original files, which no longer are what is served');
});

test('a malformed import map is left alone, and other JSON scripts are not touched', () => {
	const bad = `<script type="importmap">{"imports": nope}</script>`;
	assert.equal(page(bad), bad);
	const json = `<script type="application/json">{"u":"https://cdn.example/x.js"}</script>`;
	assert.equal(page(json), json);
});

test('subresources and stylesheets of a document name the proxy', () => {
	const out = page(
		`<link rel="stylesheet" href="https://cdn.example/a.css" integrity="sha256-x"><link rel="preload" as="image" imagesrcset="https://cdn.example/i1.png 1x, https://cdn.example/i2.png 2x"><img src="https://cdn.example/p.png" srcset="https://cdn.example/p2.png 2x"><div style="background:url(https://cdn.example/b.png)"></div><style>@import "https://cdn.example/c.css"; .x{background:url(//cdn.example/d.png)}</style>`,
	);
	assert.match(out, new RegExp(`href="${P}https:cdn.example/a.css"`));
	assert.doesNotMatch(out, /integrity="sha256-x"/);
	assert.match(out, new RegExp(`imagesrcset="${P}https:cdn.example/i1.png 1x, ${P}https:cdn.example/i2.png 2x"`));
	assert.match(out, new RegExp(`src="${P}https:cdn.example/p.png"`));
	assert.match(out, new RegExp(`url\\(${P}https:cdn.example/b.png\\)`));
	assert.match(out, new RegExp(`@import "${P}https:cdn.example/c.css"`));
	assert.match(out, /url\(\/\/localhost:8080\/dynamo\/~\/https:cdn.example\/d.png\)/);
	assert.doesNotMatch(out, /https:\/\/cdn\.example/);
});

test('import() of an absolute URL goes through the runtime, a relative one stays', () => {
	assert.match(rewriteJs(`import("https://cdn.example/m.js")`), /\$dy\$i\(/);
	assert.match(rewriteJs(`import("//cdn.example/m.js")`), /\$dy\$i\(/);
	assert.equal(rewriteJs(`import("./m.js")`), `import("./m.js")`);
});

test('static import specifiers name the same URL import() and the import map do', () => {
	const inline = (code) => page(`<script type="module">${code}</script>`).replace(/^<script type="module">|<\/script>$/g, '');
	const to = `${P}https:cdn.example/`;
	assert.equal(inline(`import "https://cdn.example/a.js";`), `import "${to}a.js";`);
	assert.equal(inline(`import * as r from 'https://cdn.example/b.js';`), `import * as r from '${to}b.js';`);
	assert.equal(
		inline(`import d, {\n x as y,\n z\n} from "https://cdn.example/c.js?q=1";\nimport("https://cdn.example/d.js");`),
		`import d, {\n x as y,\n z\n} from "${to}c.js?q=1";\nimport($dy$i("https://cdn.example/d.js")/*$dy$i*/);`,
	);
	// what stays: relative specifiers (they resolve under the proxy), and text that only looks like an import
	const same = `import a from "./a.js"; import { b } from "../b.js"; const s = 'import "https://cdn.example/x.js"'; obj.import = "https://cdn.example/y.js";`;
	assert.equal(inline(same), same);
});

test('a static import with a long clause is still found', () => {
	const names = Array.from({ length: 400 }, (_, i) => `export${i} as e${i}`).join(',');
	const out = page(`<script type="module">import{${names}}from"https://cdn.example/big.js";</script>`);
	assert.match(out, new RegExp(`from"${P}https:cdn.example/big.js"`));
});
