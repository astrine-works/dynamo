// run every case natively and through dynamo (demo server on :8080), diff results
import { createServer } from 'node:http';
// node bench/semantics/run.mjs  (needs playwright-core and a dynamo demo on :8080, DY_ALLOW_PRIVATE=1)
const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright-core');
import { cases, asyncCases } from './cases.mjs';
const page = '<!doctype html><title>sem</title><body><script>window.R = {};</script>' +
	Object.entries(cases).map(([k, body]) => `<script>try { R[${JSON.stringify(k)}] = JSON.stringify((function () { ${body} })()); } catch (e) { R[${JSON.stringify(k)}] = 'THROW ' + e.name + ': ' + e.message; }</script>`).join('\n') +
	Object.entries(asyncCases).map(([k, body]) => `<script>R[${JSON.stringify(k)}] = Promise.race([(async function () { ${body} })(), new Promise((_, j) => setTimeout(() => j({ name: 'Timeout', message: 'never settled' }), 6000))]).then((v) => JSON.stringify(v), (e) => 'THROW ' + e.name + ': ' + e.message);</script>`).join('\n') +
	'<script>window.addEventListener("load", async () => { for (const k in R) R[k] = await R[k]; document.title = "done"; });</script>';
// (/echo: what the server was told about who is asking)
const up = createServer((q, s) =>
	q.url.startsWith('/echo')
		? s.writeHead(200, { 'content-type': 'text/plain' }).end(JSON.stringify([q.headers['sec-fetch-site'], q.headers.referer?.replace(/:\d+/, ''), q.headers.origin?.replace(/:\d+/, ''), q.headers.cookie ?? null]))
		: s.writeHead(200, { 'content-type': 'text/html' }).end(page),
);
await new Promise((r) => up.listen(0, '127.0.0.1', r));
const U = `http://127.0.0.1:${up.address().port}/`;
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const out = {};
for (const via of ['native', 'dynamo']) {
	const ctx = await browser.newContext();
	const p = await ctx.newPage();
	let fr;
	if (via === 'native') { await p.goto(U); fr = p.mainFrame(); }
	else {
		await p.goto(`http://localhost:${process.env.PORT || 8080}/?url=https://example.com`); await p.waitForTimeout(1500);
		await p.evaluate((u) => (document.getElementById('view').src = dy.encode(u)), U);
		for (let i = 0; i < 50 && !fr; i++) { await p.waitForTimeout(200); fr = p.frames().find((f) => f.url().includes('127.0.0.1')); }
	}
	await fr.waitForFunction(() => document.title === 'done', null, { timeout: 30000 }).catch(async (e) => { console.log(via, 'not done; title', await fr.evaluate(() => document.title).catch(() => '?')); });
	out[via] = await fr.evaluate(() => window.R);
	await ctx.close();
}
await browser.close(); up.close();
let same = 0; const diff = [];
for (const k of [...Object.keys(cases), ...Object.keys(asyncCases)]) {
	const n = out.native[k], d = out.dynamo[k];
	if (n === d) same++; else diff.push([k, n, d]);
}
console.log(`${same} / ${Object.keys(cases).length + Object.keys(asyncCases).length} identical`);
for (const [k, n, d] of diff) console.log(`DIFF ${k}\n   native ${String(n).slice(0, 200)}\n   dynamo ${String(d).slice(0, 200)}`);
