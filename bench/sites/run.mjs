// Loads real sites through a running dynamo server, over conduit and over the
// relay, and directly for comparison, and says what went wrong: blank pages,
// script errors the direct load does not have, requests the worker refused,
// WebSockets that never open.
//
//   cd bench/sites && npm install
//   node run.mjs [--base=http://localhost:8080/] [--browser=firefox|chrome]
//                [--transport=conduit,relay] [--wait=15] [--out=out]
//                [--profile=dir] [--min-free=3] [--max-mem=3] [url …]
//
// --profile keeps one browser profile between runs: sign in to a site in it
// (--headed) to test what only a signed-in user sees.
//
// One browser with one site open at a time, restarted every few sites, and the
// run stops when less than --min-free GiB of memory is available: real sites
// are heavy. Do not run several at once. One page can still balloon
// (speedtest.net through the proxy took a content process to 9 GB and the
// machine with it), so the browser runs in a cgroup capped at --max-mem GiB.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import puppeteer from 'puppeteer-core';

const flags = {};
const urls = [];
for (const a of process.argv.slice(2)) {
	const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
	if (m) flags[m[1]] = m[2] ?? true;
	else urls.push(a);
}
const base = flags.base ?? 'http://localhost:8080/';
const browser = flags.browser ?? 'firefox';
const transports = String(flags.transport ?? 'conduit,relay').split(',');
const wait = Number(flags.wait ?? 15) * 1000;
const out = flags.out ?? 'out';
const minFree = Number(flags['min-free'] ?? 3);
const PER_BROWSER = 8;
// GiB the system could still hand out (Linux; elsewhere not known)
const available = () => {
	try {
		return Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))[1]) / 2 ** 20;
	} catch {
		return Infinity;
	}
};
const sites = urls.length ? urls : readFileSync(new URL('./sites.txt', import.meta.url), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const maxMem = Number(flags['max-mem'] ?? 3);
/** `exe` started inside a memory-capped scope of its own, where systemd can make one */
function capped(exe) {
	if (spawnSync('systemd-run', ['--user', '--scope', '-q', 'true']).status !== 0) {
		console.warn('no systemd-run: the browser is not memory-capped, watch it');
		return exe;
	}
	const wrapper = join(mkdtempSync(join(tmpdir(), 'dy-cap-')), basename(exe));
	writeFileSync(wrapper, `#!/bin/sh\nexec systemd-run --user --scope -q -p MemoryMax=${maxMem}G -p MemorySwapMax=0 '${exe}' "$@"\n`, { mode: 0o755 });
	process.on('exit', () => rmSync(join(wrapper, '..'), { recursive: true, force: true }));
	return wrapper;
}
const executablePath = capped(browser === 'chrome' ? (process.env.CHROME ?? '/usr/bin/google-chrome-stable') : (process.env.FIREFOX ?? '/usr/bin/firefox'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(out, { recursive: true });

// runs in the page before anything of the site's (or dynamo's)
function watch() {
	const seen = (window.__battery = { errors: [], sockets: {} });
	addEventListener('error', (e) => e.message && seen.errors.push(e.message), true);
	addEventListener('unhandledrejection', (e) => seen.errors.push(`unhandled: ${e.reason?.message ?? e.reason}`));
	// conduit sockets: what the page asks the SharedWorker for, and hears back
	const send = MessagePort.prototype.postMessage;
	const heard = new WeakSet();
	MessagePort.prototype.postMessage = function (m, ...rest) {
		if (typeof m?.type === 'string' && m.type.startsWith('ws-') && m.type === 'ws-open') seen.sockets[m.id] = { url: String(m.url).split('?')[0], state: 'connecting' };
		if (!heard.has(this)) {
			heard.add(this);
			this.addEventListener('message', ({ data }) => {
				const s = data?.type === 'ws-event' && seen.sockets[data.id];
				if (s && data.event !== 'message') s.state = data.event;
			});
		}
		return send.call(this, m, ...rest);
	};
}

const look = () => ({
	title: document.title,
	text: document.body?.innerText.replace(/\s+/g, ' ').trim().length ?? 0,
	media: [...document.querySelectorAll('img, video, canvas, svg')].filter((e) => e.getBoundingClientRect().width > 40).length,
	errors: window.__battery?.errors ?? [],
	sockets: Object.values(window.__battery?.sockets ?? {}),
});

async function load(b, url, name) {
	const page = await b.newPage();
	await page.setViewport({ width: 1365, height: 900 });
	const errors = [];
	page.on('pageerror', (e) => errors.push(String(e.message ?? e)));
	await page.evaluateOnNewDocument(watch);
	let failed = null;
	await page.goto(url, { timeout: 45000 }).catch((e) => (failed = e.message.split('\n')[0]));
	await sleep(wait);
	const state = await page.evaluate(look).catch((e) => ({ title: '', text: 0, media: 0, errors: [], sockets: [], failed: e.message.split('\n')[0] }));
	await page.screenshot({ path: join(out, `${name}.png`) }).catch(() => {});
	await page.close().catch(() => {});
	return { ...state, failed: failed ?? state.failed, errors: [...new Set([...errors, ...state.errors].map((e) => e.slice(0, 200)))] };
}

async function launch(profile) {
	return puppeteer.launch({ browser, executablePath, headless: !flags.headed, userDataDir: profile, ...(browser === 'firefox' ? { protocol: 'webDriverBiDi' } : {}) });
}

const results = [];
const refused = [];
/** a browser ready for `mode`: with dynamo's worker registered unless direct */
async function start(mode, profile) {
	const b = await launch(profile);
	if (mode !== 'direct') {
		// the demo's host page registers the worker the way an app would
		const [host] = await b.pages();
		host.on('console', (m) => m.text().includes('[dynamo]') && refused.push(m.text().slice(0, 220)));
		await host.goto(`${base}?debug${mode === 'relay' ? '&transport=auto' : ''}`);
		await sleep(4000);
	}
	return b;
}

let stopped = false;
for (const mode of ['direct', ...transports]) {
	if (stopped) break;
	const profile = flags.profile ? join(flags.profile, mode) : mkdtempSync(join(tmpdir(), 'dy-sites-'));
	const prefix = mode === 'direct' ? '' : `${base}dynamo/~/`;
	let b = null;
	let loads = 0;
	try {
		for (const [i, site] of sites.entries()) {
			if (b && (!b.connected || loads >= PER_BROWSER)) {
				await b.close().catch(() => {});
				b = null;
			}
			if (available() < minFree) {
				console.log(`stopping: less than ${minFree} GiB of memory available`);
				stopped = true;
				break;
			}
			if (!b) {
				b = await start(mode, profile);
				loads = 0;
			}
			loads++;
			const u = new URL(site);
			const url = prefix ? `${prefix}${u.protocol}${u.host}${u.pathname}${u.search}` : site;
			refused.length = 0;
			// (a site can take the whole browser with it: the next gets a new one)
			const r = await load(b, url, `${i}-${u.host}-${mode}`).catch((e) => {
				loads = PER_BROWSER;
				return { title: '', text: 0, media: 0, errors: [], sockets: [], failed: e.message.split('\n')[0] };
			});
			const row = { site, mode, ...r, refused: [...new Set(refused)] };
			const direct = results.find((x) => x.site === site && x.mode === 'direct');
			const problems = [];
			if (r.failed) problems.push(`load: ${r.failed}`);
			if (r.title === "Can't reach this page") problems.push('error page');
			if (mode !== 'direct' && direct) {
				if (r.text < direct.text * 0.3 && r.media <= direct.media * 0.3) problems.push(`blank or partial (${r.text} chars, direct ${direct.text})`);
				// (Firefox logs this for any redirected subresource a worker answers; it loads)
				const added = r.errors.filter((e) => !direct.errors.includes(e) && !e.startsWith('Failed to load ‘’. A ServiceWorker intercepted'));
				if (added.length) problems.push(`${added.length} new error(s): ${added.slice(0, 2).join(' | ').slice(0, 200)}`);
				const stuck = r.sockets.filter((s) => s.state !== 'open');
				if (stuck.length) problems.push(`sockets not open: ${stuck.map((s) => `${s.url} (${s.state})`).join(', ')}`);
			}
			row.problems = problems;
			results.push(row);
			console.log(`${mode.padEnd(8)} ${site}  ${problems.length ? problems.join('; ') : 'ok'}`);
			writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, '\t'));
		}
	} finally {
		await b?.close().catch(() => {});
		if (!flags.profile) rmSync(profile, { recursive: true, force: true });
	}
}
const proxied = results.filter((r) => r.mode !== 'direct');
console.log(`\n${proxied.filter((r) => r.problems.length).length} of ${proxied.length} proxied loads have problems; details and screenshots in ${out}/`);
