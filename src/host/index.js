// The host page's side: register the worker, make proxied URLs, drive frames.
//
//   <script src="/dynamo/host.js"></script>
//   const dy = new Dynamo();            // { base: '/dynamo/', codec: 'plain' }
//   await dy.ready;
//   dy.frame(document.querySelector('iframe')).go('https://example.com');
import { createCodec } from '../shared/url.js';

const SEARCH = 'https://duckduckgo.com/?q=%s';

export class Dynamo {
	/**
	 * @param {{ base?: string, codec?: 'plain' | 'xor', search?: string, debug?: boolean, transport?: 'auto' | 'http' | 'mux', directWebSockets?: string[] }} [opts]
	 */
	constructor(opts = {}) {
		this.base = opts.base ?? '/dynamo/';
		this.prefix = `${this.base}~/`;
		this.codec = createCodec({ prefix: this.prefix, origin: location.origin, codec: opts.codec ?? 'plain' });
		this.searchUrl = opts.search ?? SEARCH;
		const params = new URLSearchParams();
		if (opts.codec && opts.codec !== 'plain') params.set('codec', opts.codec);
		if (opts.debug) params.set('debug', '1');
		if (opts.transport && opts.transport !== 'auto') params.set('transport', opts.transport);
		// hosts whose WebSockets the browser opens itself instead of the relay
		if (opts.directWebSockets?.length) params.set('dws', opts.directWebSockets.join(','));
		const q = params.size ? `?${params}` : '';
		this.ready = Dynamo.register(`${this.base}sw.js${q}`, this.prefix);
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
		const f = {
			element: iframe,
			go(input) {
				iframe.src = dy.encode(dy.resolve(input));
			},
			get url() {
				try {
					return dy.decode(iframe.contentWindow.location.href);
				} catch {
					return null;
				}
			},
			back: () => iframe.contentWindow?.history.back(),
			forward: () => iframe.contentWindow?.history.forward(),
			reload: () => iframe.contentWindow?.location.reload(),
			/** called with the real URL whenever the frame navigates */
			onnavigate(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};
		iframe.addEventListener('load', () => {
			const u = f.url;
			if (u) for (const fn of listeners) fn(u);
		});
		window.addEventListener('message', (e) => {
			if (e.source === iframe.contentWindow && e.data?.dynamo === 'url') for (const fn of listeners) fn(e.data.url);
		});
		// a proxied page that navigates its "top" sends the host here: keep it in the frame
		if (window.navigation) {
			window.navigation.addEventListener('navigate', (e) => {
				const dest = e.destination.url;
				if (dest.startsWith(dy.codec.full) && e.cancelable && !e.hashChange) {
					e.preventDefault();
					iframe.src = dest;
				}
			});
		}
		return f;
	}
}

if (typeof window !== 'undefined') window.Dynamo = Dynamo;
