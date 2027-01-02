// The hub of site isolation: a SharedWorker on the proxy's own origin, where no
// proxied page ever runs. It has an engine (../sw/engine.js) for every site, with
// that site's cookies and caches, and answers the service worker on the site's
// origin (sw.js here) over a port. Which site a port speaks for is settled when
// it is made, from the origin the browser reports (page.js): whatever comes over
// it, it gets that site's engine and no other.
//
// The host page (../host/index.js) is the one other party: it says how dynamo is
// set up, and does what a worker can not (frames and SharedWorkers).
import { site } from '../shared/cookie.js';
import { originSite, siteOrigin } from '../shared/isolation.js';
import { createEngine } from '../sw/engine.js';

const apex = self.location.origin;
const base = self.location.pathname.replace(/[^/]*$/, '');

const db = new Promise((resolve, reject) => {
	const r = indexedDB.open('dynamo-hub', 1);
	r.onupgradeneeded = () => r.result.createObjectStore('kv');
	r.onsuccess = () => resolve(r.result);
	r.onerror = () => reject(r.error);
});
const stored = async (mode, run) => {
	const req = run((await db).transaction('kv', mode).objectStore('kv'));
	return new Promise((resolve) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => resolve(undefined);
	});
};

// --- the host ------------------------------------------------------------------
const hosts = new Set();
// dynamo's settings, as the worker's URL would carry them: the host says, and
// they are kept for a hub that a page opened with no host about
let settle;
const settled = new Promise((resolve) => (settle = resolve));
stored('readonly', (s) => s.get('params')).then((p) => p !== undefined && settle(p));
let params = null;

// what has been asked of the hosts and not answered
const asked = new Map();
let nextAsk = 1;
function ask(message, ms) {
	return new Promise((resolve) => {
		const n = nextAsk++;
		const done = (answer) => {
			clearTimeout(timer);
			asked.delete(n);
			resolve(answer);
		};
		const timer = setTimeout(done, ms, null);
		asked.set(n, done);
		// (a host page that has gone says nothing: any other one may)
		for (const port of hosts) port.postMessage({ ...message, n });
	});
}

function fromHost(port, d, ports) {
	if (d.t === 'answer') asked.get(d.n)?.(ports[0] ?? true);
	else if (d.t === 'jar') jar(d.op, d.arg).then((ok) => port.postMessage({ t: 'answer', n: d.n, ok }));
	else if (d.t === 'confirm') {
		const s = originSite(apex, d.origin);
		port.postMessage({ t: 'answer', n: d.n, ok: !!sites.get(s)?.engine?.confirm(d.token) });
	}
}

// --- the sites -----------------------------------------------------------------
/** site -> { port, engine, starting, gets, requests, handed } */
const sites = new Map();

function stateOf(s) {
	let st = sites.get(s);
	if (!st) sites.set(s, (st = { port: null, engine: null, starting: null, gets: new Map(), requests: new Map(), handed: new Map() }));
	return st;
}

// every site there has been an engine for: each has a jar to answer for
const known = stored('readonly', (s) => s.get('sites')).then((list) => new Set(list));
async function remember(s) {
	const all = await known;
	if (all.has(s)) return;
	all.add(s);
	stored('readwrite', (store) => store.put([...all], 'sites'));
}

/**
 * the host page's cookies: those each site has as a tab, which for one is what
 * it has when you go there. What frames of other sites kept is left out
 */
async function jar(op, arg) {
	const engine = (s) => engineOf(s, stateOf(s));
	if (op === 'set') {
		const bySite = new Map();
		for (const c of arg) {
			const s = site(String(c.domain ?? '').replace(/^\./, '').toLowerCase());
			if (siteOrigin(apex, s)) bySite.set(s, [...(bySite.get(s) ?? []), c]);
		}
		const taken = await Promise.all([...bySite].map(async ([s, list]) => (await engine(s)).cookies('set', list)));
		return taken.reduce((a, b) => a + b, 0);
	}
	const lists = await Promise.all(
		[...(await known)].map(async (s) => {
			const list = await (await engine(s)).cookies(op, arg);
			return op === 'list' ? list.filter((c) => site(c.domain) === s) : [];
		}),
	);
	return op === 'list' ? lists.flat() : true;
}

/** the engine of a site: the worker's own code, told it is that site's worker */
function engineOf(s, st) {
	st.starting ??= settled.then((query) => {
		remember(s);
		const origin = siteOrigin(apex, s);
		const handlers = {};
		let nextGet = 1;
		const worker = {
			location: { href: `${origin}${base}sw.js${query ? `?${query}` : ''}` },
			navigator: self.navigator,
			addEventListener: (type, fn) => (handlers[type] = fn),
			skipWaiting() {},
			clients: {
				claim() {},
				matchAll: async () => [],
				get: (id) =>
					new Promise((resolve) => {
						const n = nextGet++;
						const timer = setTimeout(() => st.gets.delete(n) && resolve(undefined), 2000);
						st.gets.set(n, (client) => {
							clearTimeout(timer);
							st.gets.delete(n);
							resolve(client ?? undefined);
						});
						st.port?.postMessage({ t: 'get', n, id });
					}),
			},
		};
		const { confirm, cookies } = createEngine(worker, {
			changed() {
				for (const port of hosts) port.postMessage({ t: 'jar-changed' });
			},
			ns: `${s} `,
			server: apex,
			caches: { open: (name) => caches.open(`${s} ${name}`) },
			conduitPort: async () => {
				const port = await ask({ t: 'conduit?' }, 3000);
				return port === true ? null : port;
			},
			// (cookie news and the debug log are for the site's own pages)
			BroadcastChannel: class {
				constructor(name) {
					this.name = name;
				}
				postMessage(message) {
					st.port?.postMessage({ t: 'broadcast', name: this.name, message });
				}
				close() {}
			},
			isolation: {
				apex,
				site: s,
				// a worker there, and a hub to answer it, before a tab is sent
				async prepare(other) {
					const to = siteOrigin(apex, other);
					if (to) await ask({ t: 'prepare', origin: to }, 5000);
					return to;
				},
				handover(other, url, ref) {
					const handed = stateOf(other).handed;
					handed.set(url, ref);
					if (handed.size > 32) handed.delete(handed.keys().next().value);
				},
				handed: (url) => st.handed.get(url),
			},
			// what is not a proxied page's is the site's worker's to fetch
			passthrough: () => PASS,
		});
		st.engine = { handlers, confirm, cookies };
		return st.engine;
	});
	return st.starting;
}

const PASS = Symbol('passthrough');

async function serve(st, engine, port, { id, request: r, clientId, resultingClientId }) {
	const abort = new AbortController();
	const held = { abort, reader: null, pull: null };
	st.requests.set(id, held);
	const request = {
		...r,
		headers: new Headers(r.headers),
		signal: abort.signal,
		arrayBuffer: async () => r.body ?? new ArrayBuffer(0),
		json: async () => JSON.parse(new TextDecoder().decode(r.body)),
	};
	let answer = null;
	let res;
	try {
		engine.handlers.fetch({ request, clientId, resultingClientId, respondWith: (p) => (answer = p), waitUntil() {} });
		res = answer === null ? PASS : await answer;
	} catch {
		res = Response.error();
	}
	if (res === PASS || res.type === 'error') {
		st.requests.delete(id);
		return port.postMessage({ t: res === PASS ? 'pass' : 'fail', id });
	}
	const headers = [...res.headers];
	// a document of a site is framed by that site's pages and the host, nothing
	// else: the browser holds to this whatever any other page does
	if (r.mode === 'navigate') headers.push(['content-security-policy', `frame-ancestors 'self' ${apex}`]);
	held.reader = res.body?.getReader() ?? null;
	port.postMessage({ t: 'head', id, status: res.status, statusText: res.statusText, headers, body: held.reader !== null });
	if (held.reader === null) st.requests.delete(id);
}

async function pull(st, port, id) {
	const held = st.requests.get(id);
	if (!held?.reader) return;
	try {
		const { value, done } = await held.reader.read();
		if (done) {
			st.requests.delete(id);
			port.postMessage({ t: 'end', id });
		} else port.postMessage({ t: 'chunk', id, chunk: value });
	} catch {
		st.requests.delete(id);
		port.postMessage({ t: 'broken', id });
	}
}

// A proxied page's WebSockets under conduit: its messages go on to the conduit
// SharedWorker over a port of the hub's own. Opening, sending and closing is all
// it can say there
const SOCKET = new Set(['ws-open', 'ws-send', 'ws-close']);
async function sockets(port) {
	const waiting = [];
	let on = null;
	port.onmessage = ({ data }) => {
		if (!SOCKET.has(data?.type)) return;
		if (on) on.postMessage(data);
		else waiting.push(data);
	};
	const conduit = await ask({ t: 'conduit?' }, 3000);
	if (!conduit || conduit === true) return;
	on = conduit;
	on.onmessage = ({ data }) => data.type === 'ws-event' && port.postMessage(data);
	for (const data of waiting.splice(0)) on.postMessage(data);
}

function connect(origin, port) {
	const s = originSite(apex, origin);
	// (a registrable domain: a label naming less would be a second jar for it)
	if (s === null || site(s) !== s) return;
	const st = stateOf(s);
	// what arrives is dealt with in order, once there is an engine
	port.onmessage = ({ data: d, ports }) => {
		st.port = port;
		if (d.t === 'got') st.gets.get(d.n)?.(d.client);
		else if (d.t === 'pull') pull(st, port, d.id);
		else if (d.t === 'cancel' || d.t === 'abort') {
			const held = st.requests.get(d.id);
			held?.abort.abort();
			held?.reader?.cancel().catch(() => {});
			if (d.t === 'cancel') st.requests.delete(d.id);
		} else if (d.t === 'ping') port.postMessage({ t: 'pong' });
		else if (d.t === 'sockets') sockets(ports[0]);
		else if (d.t === 'fetch') engineOf(s, st).then((engine) => serve(st, engine, port, d));
		else if (d.t === 'message') engineOf(s, st).then((engine) => engine.handlers.message({ data: d.data, source: d.source, waitUntil() {} }));
	};
	st.port = port;
}

self.onconnect = (e) => {
	const port = e.ports[0];
	port.onmessage = ({ data: d, ports }) => {
		if (d.t === 'host') {
			hosts.add(port);
			if (params !== d.params) {
				params = d.params;
				stored('readwrite', (s) => s.put(d.params, 'params'));
			}
			settle(d.params);
		} else if (d.t === 'site') connect(d.origin, ports[0]);
		else if (hosts.has(port)) fromHost(port, d, ports);
	};
};
