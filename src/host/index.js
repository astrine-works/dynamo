// The host page's side: register the worker, make proxied URLs, drive frames.
//
//   <script src="/dynamo/host.js"></script>
//   const dy = new Dynamo();            // { base: '/dynamo/', codec: 'plain' }
//   await dy.ready;
//   dy.frame(document.querySelector('iframe')).go('https://example.com');
import { createCodec } from '../shared/url.js';
import { postForm } from '../shared/post.js';
import { conduitConfig, conduitPage } from '../conduit/page.js';
import { originSite, within } from '../shared/isolation.js';

const HUB = typeof __HUB_VERSION__ === 'string' ? __HUB_VERSION__ : 'dev';

const SEARCH = 'https://duckduckgo.com/?q=%s';

export class Dynamo {
	/**
	 * @param {{ base?: string, codec?: 'plain' | 'xor', search?: string, debug?: boolean, transport?: 'conduit' | 'auto' | 'http' | 'mux', directWebSockets?: string[], webrtc?: { iceServers?: { urls: string | string[], username?: string, credential?: string }[], direct?: boolean }, conduit?: { client?: 'epoxy' | 'libcurl', wisp?: string, module?: string, fallback?: boolean }, isolation?: boolean, cookies?: boolean }} [opts]
	 *   `transport`: 'conduit' (the default) does TLS in the browser, through Epoxy or
	 *   (`conduit: { client: 'libcurl' }`) libcurl.js, and reaches the server over Wisp;
	 *   it falls back to the relay (`'auto'`) where the server does not serve that client or the browser has no SharedWorker. 'auto' | 'http' | 'mux'
	 *   pick how the relay itself is spoken to. `isolation`: every site on an origin of its own, a subdomain of this
	 *   page's host (the server's `isolation` option has to name that host). `cookies`: let this page read and write
	 *   the proxy's cookies (`dy.cookies`)
	 */
	constructor(opts = {}) {
		this.base = opts.base ?? '/dynamo/';
		this.prefix = `${this.base}~/`;
		this.codec = createCodec({ prefix: this.prefix, origin: location.origin, codec: opts.codec ?? 'plain' });
		this.searchUrl = opts.search ?? SEARCH;
		this.isolation = !!opts.isolation;
		/** the proxied sites' cookies, HttpOnly ones and all; null unless asked for */
		this.cookies = opts.cookies ? this.cookieApi() : null;
		/** gives the conduit SharedWorker another Wisp URL; null without conduit */
		this.wisp = null;
		const params = new URLSearchParams();
		if (opts.codec && opts.codec !== 'plain') params.set('codec', opts.codec);
		if (opts.debug) params.set('debug', '1');
		// hosts whose WebSockets the browser opens itself instead of the relay
		if (opts.directWebSockets?.length) params.set('dws', opts.directWebSockets.join(','));
		// the TURN servers WebRTC may relay through (relay-only, never anything else)
		// (direct: the browser makes WebRTC connections itself, with the page's own servers, and so shows its addresses to them)
		if (opts.webrtc?.iceServers?.length || opts.webrtc?.direct) params.set('rtc', JSON.stringify({ iceServers: opts.webrtc.iceServers ?? [], ...(opts.webrtc.direct ? { direct: true } : {}) }));
		if (opts.cookies) params.set('cookies', '1');
		const wanted = opts.transport ?? 'conduit';
		const config = conduitConfig(location.origin, this.base, opts.conduit);
		this.ready = (async () => {
			// Conduit needs a SharedWorker and its client's module (an optional
			// dependency, which the server serves when it is installed)
			const conduit = wanted === 'conduit' && typeof SharedWorker !== 'undefined' && (await Dynamo.reachable(config.module));
			if (!conduit && opts.conduit?.fallback === false) throw new Error('dynamo: conduit is unavailable here, and conduit.fallback is false');
			if (wanted === 'conduit' && !conduit) console.warn(`dynamo: conduit is unavailable here (no SharedWorker, or no ${config.client} at`, config.module, '); using the relay');
			if (conduit) {
				params.set('conduit', opts.conduit ? JSON.stringify(opts.conduit) : '1');
				// answers the worker when it asks for a port, and starts the client now
				// (the SharedWorker lives as long as a page that started it)
				try {
					const page = conduitPage(window, this.base, config);
					page.connect();
					// (the config too: what connects from here on is told the new one)
					this.wisp = (url) => {
						config.wisp = url;
						page.connect().postMessage({ type: 'wisp', wisp: url });
					};
				} catch (err) {
					if (opts.conduit?.fallback === false) throw err;
					console.warn('dynamo: conduit setup failed, using the relay:', err);
				}
			} else if (wanted !== 'conduit' && wanted !== 'auto') params.set('transport', wanted);
			if (this.isolation) return this.startHub(String(params), conduit ? config : null);
			const q = params.size ? `?${params}` : '';
			return Dynamo.register(`${this.base}sw.js${q}`, this.prefix);
		})();
	}

	/**
	 * another Wisp URL for the conduit transport, as when a token in it is
	 * renewed. Connections made from now on use it
	 */
	async setWisp(url) {
		await this.ready;
		if (!this.wisp) throw new Error('dynamo: setWisp() needs the conduit transport');
		this.wisp(url);
	}

	cookieApi() {
		const listeners = new Set();
		this.cookiesChanged = () => {
			for (const fn of listeners) fn();
		};
		navigator.serviceWorker?.addEventListener('message', (e) => e.data?.dy === 'jar-changed' && this.cookiesChanged());
		navigator.serviceWorker?.startMessages();
		const ask = async (op, arg) => {
			const reg = await this.ready;
			if (this.isolation) return this.askHub({ t: 'jar', op, arg });
			const { port1, port2 } = new MessageChannel();
			return new Promise((resolve) => {
				port1.onmessage = (e) => {
					port1.close();
					resolve(e.data);
				};
				reg.active.postMessage({ dy: 'jar', op, arg }, [port2]);
			});
		};
		const set = (list) => ask('set', list);
		return {
			/** every cookie: { name, value, domain, hostOnly, path, expires, secure, httpOnly, sameSite } */
			list: () => ask('list'),
			/** add or replace cookies ({ name, value, domain, ... }; `expires` in the past removes); how many were taken */
			set,
			/** remove every cookie, or those of a site ('example.com') */
			clear: (site) => ask('clear', site).then(() => {}),
			/** set() what Scramjet's `cookieJar.dump()` gave */
			importScramjet: (dump) => set(Object.values(typeof dump === 'string' ? JSON.parse(dump) : dump).map((c) => ({ ...c, hostOnly: !!c.hostOnly }))),
			/** called after cookies change, whoever changed them */
			onchange(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};
	}

	/**
	 * site isolation: dynamo runs in a SharedWorker here (src/hub), and each
	 * site's origin has a worker that asks it. This page keeps a bridge.html for
	 * every site in use, and says which frames are its own
	 */
	async startHub(params, conduit) {
		if (typeof SharedWorker === 'undefined') throw new Error('dynamo: site isolation needs SharedWorker');
		// (a worker of this origin's own would run proxied pages on it)
		const old = await navigator.serviceWorker?.getRegistration(this.prefix);
		if (old && old.scope === new URL(this.prefix, location.href).href) await old.unregister();

		const apex = location.origin;
		const worker = new SharedWorker(`${this.base}hub.js?v=${HUB}`, { name: `dynamo-hub-${HUB}` });
		const hub = worker.port;
		/** origin -> its bridge: { frame, ready } */
		const bridges = new Map();
		const bridge = (origin) => {
			let b = bridges.get(origin);
			if (b) return b.ready;
			const frame = document.createElement('iframe');
			frame.hidden = true;
			let connected;
			const ready = new Promise((resolve) => (connected = resolve));
			bridges.set(origin, (b = { frame, ready, connected }));
			frame.src = `${origin}${this.base}bridge.html`;
			document.documentElement.append(frame);
			return ready;
		};
		this.bridge = bridge;

		let conduitSocket = null;
		if (conduit) {
			conduitSocket = () => {
				const w = new SharedWorker(`${this.base}conduit-worker.js?v=${typeof __CONDUIT_VERSION__ === 'string' ? __CONDUIT_VERSION__ : 'dev'}`, { type: 'module', name: `dynamo-conduit-${conduit.client}-${typeof __CONDUIT_VERSION__ === 'string' ? __CONDUIT_VERSION__ : 'dev'}` });
				w.port.postMessage({ type: 'init', config: conduit });
				return w.port;
			};
			this.wisp = (url) => {
				conduit.wisp = url;
				conduitSocket().postMessage({ type: 'wisp', wisp: url });
			};
		}

		/** what the hub has been asked and not answered */
		const asked = new Map();
		let nextAsk = 1;
		this.askHub = (message) =>
			new Promise((resolve) => {
				const n = nextAsk++;
				asked.set(n, (answer) => {
					asked.delete(n);
					resolve(answer);
				});
				hub.postMessage({ ...message, n });
			});
		hub.onmessage = async ({ data: d }) => {
			if (d.t === 'answer') asked.get(d.n)?.(d.ok);
			else if (d.t === 'jar-changed') this.cookiesChanged?.();
			else if (d.t === 'prepare') {
				await bridge(d.origin);
				hub.postMessage({ t: 'answer', n: d.n });
			} else if (d.t === 'conduit?' && conduitSocket) {
				const channel = new MessageChannel();
				conduitSocket().postMessage({ type: 'port', port: channel.port2 }, [channel.port2]);
				hub.postMessage({ t: 'answer', n: d.n }, [channel.port1]);
			}
		};
		window.addEventListener('message', async (e) => {
			const site = originSite(apex, e.origin);
			if (site === null) return;
			const b = bridges.get(e.origin);
			if (b && e.source === b.frame.contentWindow) {
				if (e.data?.dy === 'connected') b.connected();
				return;
			}
			// a frame of this page's own asking to be let in (src/sw/engine.js: gate)
			if (e.data?.dy !== 'confirm' || e.source?.parent !== window) return;
			const from = e.source;
			if (!(await this.askHub({ t: 'confirm', origin: e.origin, token: e.data.token }))) return;
			bridge(e.origin);
			from.postMessage({ dy: 'go' }, e.origin);
		});
		hub.postMessage({ t: 'host', params });
	}

	/** whether a URL answers (a conduit client a server may or may not serve) */
	static reachable(url) {
		return fetch(url, { method: 'HEAD' }).then((r) => r.ok, () => false);
	}

	/** register the worker; resolves once it controls new navigations under the prefix */
	static async register(script, scope) {
		if (!('serviceWorker' in navigator)) throw new Error('dynamo needs service workers (and a secure context)');
		const reg = await navigator.serviceWorker.register(script, { scope, updateViaCache: 'none' });
		const sw = reg.installing || reg.waiting || reg.active;
		if (sw && sw.state !== 'activated')
			await new Promise((resolve) => {
				const done = () => sw.state === 'activated' && resolve();
				sw.addEventListener('statechange', done);
				done();
			});
		return reg;
	}

	/** the proxied URL of a real one */
	encode(url) {
		return this.codec.encode(url);
	}

	/** the real URL of a proxied one (or null) */
	decode(url) {
		// (with site isolation, on a site's origin as on this one)
		if (this.isolation && originSite(location.origin, url) !== null) {
			const u = new URL(url);
			return this.codec.decode(`${location.origin}${u.pathname}${u.search}${u.hash}`);
		}
		return this.codec.decode(url);
	}

	/** what an address bar's text means: a URL, or a search */
	resolve(input) {
		const s = String(input).trim();
		if (/^https?:\/\//i.test(s)) return s;
		if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) || /^localhost(:\d+)?(\/|$)/.test(s)) return `https://${s}`;
		return this.searchUrl.replace('%s', encodeURIComponent(s));
	}

	/** drive an iframe */
	frame(iframe) {
		const dy = this;
		const listeners = new Set();
		// with site isolation the frame is another origin's: where it is is what
		// it says, believed as far as the site its origin is for
		let said = null;
		let at = null;
		const history = (command) => iframe.contentWindow?.postMessage({ dynamo: 'history', command }, at ?? '*');
		const f = {
			element: iframe,
			go(input) {
				iframe.src = dy.encode(dy.resolve(input));
			},
			get url() {
				if (dy.isolation) return said;
				try {
					return dy.decode(iframe.contentWindow.location.href);
				} catch {
					return null;
				}
			},
			back: () => (dy.isolation ? history('back') : iframe.contentWindow?.history.back()),
			forward: () => (dy.isolation ? history('forward') : iframe.contentWindow?.history.forward()),
			reload: () => (dy.isolation ? history('reload') : iframe.contentWindow?.location.reload()),
			/** called with the real URL whenever the frame navigates */
			onnavigate(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};
		iframe.addEventListener('load', () => {
			if (dy.isolation) return;
			const u = f.url;
			if (u) for (const fn of listeners) fn(u);
		});
		window.addEventListener('message', (e) => {
			if (e.source !== iframe.contentWindow || e.data?.dynamo !== 'url') return;
			if (dy.isolation) {
				const site = originSite(location.origin, e.origin);
				let real = null;
				try {
					real = new URL(e.data.url);
				} catch {}
				if (site === null || !real || !/^https?:$/.test(real.protocol) || !within(real.hostname, site)) return;
				said = real.href;
				at = e.origin;
				// (a bridge for the site a tab is on, should its worker restart)
				dy.bridge?.(e.origin);
				for (const fn of listeners) fn(said);
				return;
			}
			// (where the frame is, not where a message says: a page may have sent it)
			const u = f.url;
			if (u) for (const fn of listeners) fn(u);
		});
		// a proxied page that navigates its "top" sends the host here: keep it
		// in the frame, a POST form with its body
		if (window.navigation) {
			window.navigation.addEventListener('navigate', (e) => {
				const dest = e.destination.url;
				if (dest.startsWith(dy.codec.full) && e.cancelable && !e.hashChange) {
					e.preventDefault();
					const doc = e.formData ? iframe.contentDocument : null;
					if (doc) postForm(doc, dy.codec.decode(dest) ?? dest, e.formData, e.sourceElement?.enctype);
					else iframe.src = dest;
				}
			});
		}
		return f;
	}
}

if (typeof window !== 'undefined') window.Dynamo = Dynamo;
