// A site origin's service worker, with site isolation: it has no state and does
// no work of its own. What the site's pages ask for and say goes to the hub
// (index.js) over a port, and what comes back is handed to them.
import { loadingPage } from '../shared/isolation.js';

const sw = self;
const origin = sw.location.origin;
const base = sw.location.pathname.replace(/[^/]*$/, '');
const prefix = `${base}~/`;
const bridge = `${origin}${base}bridge.html`;

/** the port to the hub in use: { port, heard, pongs, requests: id -> what hears of it } */
let link = null;
let nextId = 1;
const attached = new Set();

function attach(port) {
	const l = { port, heard: Date.now(), pongs: [], requests: new Map() };
	port.onmessage = ({ data: d }) => {
		l.heard = Date.now();
		if (d.t === 'pong') for (const done of l.pongs.splice(0)) done(true);
		else if (d.t === 'get') sw.clients.get(d.id).then((c) => port.postMessage({ t: 'got', n: d.n, client: c ? { id: c.id, url: c.url } : null }));
		else if (d.t === 'broadcast') {
			const channel = new BroadcastChannel(d.name);
			channel.postMessage(d.message);
			channel.close();
		} else l.requests.get(d.id)?.(d);
	};
	link = l;
	for (const done of [...attached]) done();
}

// (the hub goes with the last page holding it, and no port says so)
const ping = (l) =>
	new Promise((resolve) => {
		const t = setTimeout(() => resolve(false), 1000);
		l.pongs.push(() => {
			clearTimeout(t);
			resolve(true);
		});
		l.port.postMessage({ t: 'ping' });
	});

/** a live port: the one in use, or one a bridge page is asked for; null where there is none */
async function connect() {
	const l = link;
	if (l && (Date.now() - l.heard < 1000 || (await ping(l)))) return l;
	if (link === l) link = null;
	if (link) return link;
	const pages = (await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => c.url.startsWith(bridge));
	if (!pages.length) return null;
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(t);
			attached.delete(done);
			resolve(link);
		};
		const t = setTimeout(done, 3000);
		attached.add(done);
		for (const c of pages) c.postMessage({ dy: 'hub?' });
	});
}

sw.addEventListener('install', () => sw.skipWaiting());
sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));

sw.addEventListener('message', (e) => {
	const d = e.data;
	const from = e.source;
	if (!d || typeof d !== 'object' || !d.dy || !from) return;
	// (bridge.html is this worker's own page, never a proxied one)
	if (d.dy === 'hub') {
		if (!e.ports[0] || !from.url.startsWith(bridge)) return;
		attach(e.ports[0]);
		return from.postMessage({ dy: 'hub-ok' });
	}
	e.waitUntil(
		connect().then((l) => {
			if (!l) return;
			if (d.dy === 'sockets') l.port.postMessage({ t: 'sockets' }, [e.ports[0]]);
			else l.port.postMessage({ t: 'message', data: d, source: { id: from.id, url: from.url } });
		}),
	);
});

const notFound = () => new Response('not found', { status: 404, statusText: 'Not Found' });

sw.addEventListener('fetch', (e) => {
	const url = e.request.url;
	if (url.startsWith(`${origin}${base}`) && !url.startsWith(origin + prefix)) {
		// dynamo's own files come from the network; its relay is no page's to ask
		if (/^(?:r|wt)(?:\?|$)/.test(url.slice(origin.length + base.length))) e.respondWith(notFound());
		return;
	}
	let over;
	const done = new Promise((resolve) => (over = resolve));
	e.respondWith(forward(e, over));
	// (a body still coming keeps the worker up)
	e.waitUntil(done);
});

async function forward(e, over) {
	const req = e.request;
	const l = await connect();
	if (!l) {
		over();
		if (req.mode !== 'navigate') return Response.error();
		return new Response(loadingPage(base), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
	}
	const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.arrayBuffer();
	const id = nextId++;
	const request = {
		url: req.url,
		method: req.method,
		headers: [...req.headers],
		mode: req.mode,
		destination: req.destination,
		credentials: req.credentials,
		cache: req.cache,
		redirect: req.redirect,
		referrer: req.referrer,
		referrerPolicy: req.referrerPolicy,
		isReloadNavigation: req.isReloadNavigation,
		body,
	};
	return new Promise((resolve) => {
		let ctrl = null;
		let pulled = null;
		const finish = () => {
			l.requests.delete(id);
			req.signal?.removeEventListener('abort', aborted);
			over();
		};
		const aborted = () => {
			l.port.postMessage({ t: 'abort', id });
			finish();
			resolve(Response.error());
		};
		req.signal?.addEventListener('abort', aborted);
		l.requests.set(id, (d) => {
			if (d.t === 'head') {
				const stream = d.body
					? new ReadableStream({
							start: (c) => void (ctrl = c),
							pull: () =>
								new Promise((next) => {
									pulled = next;
									l.port.postMessage({ t: 'pull', id });
								}),
							cancel() {
								l.port.postMessage({ t: 'cancel', id });
								finish();
							},
						})
					: null;
				if (!d.body) finish();
				resolve(new Response(stream, { status: d.status, statusText: d.statusText, headers: d.headers }));
			} else if (d.t === 'chunk') {
				ctrl.enqueue(d.chunk);
				pulled?.();
			} else if (d.t === 'end') {
				ctrl.close();
				pulled?.();
				finish();
			} else if (d.t === 'broken') {
				ctrl.error(new TypeError('network error'));
				pulled?.();
				finish();
			} else {
				finish();
				resolve(d.t === 'pass' ? fetch(req) : Response.error());
			}
		});
		l.port.postMessage({ t: 'fetch', id, request, clientId: e.clientId, resultingClientId: e.resultingClientId }, body ? [body] : []);
	});
}
