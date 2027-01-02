// A page's end of conduit: it gives the service worker a port to the
// SharedWorker whenever the worker asks for one, and carries the page's
// WebSockets. Used by the host page and by the runtime in proxied pages.
//
// The service worker asks (`{ dy: 'conduit?' }`) instead of being handed a
// port once, because it has no other way to get one: it cannot start a
// SharedWorker itself, a restart forgets its ports, and a SharedWorker dies
// with the last page that started it.

const VERSION = typeof __CONDUIT_VERSION__ === 'string' ? __CONDUIT_VERSION__ : 'dev';

/**
 * @param {Window & typeof globalThis} win  the realm, before anything in it is hooked
 * @param {string} base  the URL directory dynamo is served from, absolute
 * @param {{ wisp: string, module: string }} config
 * @param {(() => MessagePort) | null} [link]  site isolation: a port for this page's sockets from elsewhere
 */
export function conduitPage(win, base, config, link = null) {
	const { SharedWorker, MessageChannel, ArrayBuffer } = win;
	if (!SharedWorker && !link) return null;
	// (the hub has the conduit ports it needs from the host)
	const container = link ? null : win.navigator.serviceWorker;
	const sockets = new Map();
	let port = null;
	let nextId = 1;

	const connect = () => {
		if (port) return port;
		port = link ? link() : new SharedWorker(`${base}conduit-worker.js?v=${VERSION}`, { type: 'module', name: `dynamo-conduit-${config.client}-${VERSION}` }).port;
		port.onmessage = (e) => {
			const msg = e.data;
			if (msg.type === 'error') return console.warn('dynamo: conduit failed to start:', msg.error);
			if (msg.type !== 'ws-event') return;
			const on = sockets.get(msg.id);
			if (!on) return;
			if (msg.event === 'close') sockets.delete(msg.id);
			on(msg);
		};
		if (!link) port.postMessage({ type: 'init', config });
		return port;
	};

	container?.addEventListener('message', (e) => {
		if (e.data?.dy !== 'conduit?') return;
		const channel = new MessageChannel();
		try {
			connect().postMessage({ type: 'port', port: channel.port2 }, [channel.port2]);
		} catch {
			return; // no SharedWorker for this document (sandboxed): another page answers
		}
		e.source.postMessage({ dy: 'conduit', port: channel.port1 }, [channel.port1]);
	});
	container?.startMessages();

	// Attach now, not when first asked: a SharedWorker is frozen with the last
	// page that holds it, and this page's requests are already on their way to
	// it when the one it replaces goes. Attaching wakes it.
	try {
		connect();
	} catch {}

	return {
		connect,
		/** open a WebSocket; `on` receives its { event, data, code, reason }. `ticket`: the service worker's word on it (its cookies) is to be waited for */
		open(url, protocols, headers, ticket, on) {
			const p = connect();
			const id = nextId++;
			sockets.set(id, on);
			p.postMessage({ type: 'ws-open', id, url, protocols, headers, ticket });
			return {
				send: (data) => p.postMessage({ type: 'ws-send', id, data }, data instanceof ArrayBuffer ? [data] : []),
				close: (code, reason) => p.postMessage({ type: 'ws-close', id, code, reason }),
			};
		},
	};
}

/**
 * the SharedWorker's configuration: the server's own Wisp endpoint and the chosen
 * client ('epoxy', the default, or 'libcurl'), unless the host page names others
 */
export function conduitConfig(origin, base, custom) {
	const client = custom?.client ?? 'epoxy';
	return { wisp: `${origin.replace(/^http/, 'ws')}${base}c`, module: `${origin}${base}${client}.js`, ...custom, client };
}
