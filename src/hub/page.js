// hub.html, on the proxy's own origin, framed by a bridge.html on a site's: it
// gives that page a port to the hub for its site. The browser says which site
// that is; nothing the page says is asked.
import { originSite } from '../shared/isolation.js';

const VERSION = typeof __HUB_VERSION__ === 'string' ? __HUB_VERSION__ : 'dev';
const base = location.pathname.replace(/[^/]*$/, '');
const hub = new SharedWorker(`${base}hub.js?v=${VERSION}`, { name: `dynamo-hub-${VERSION}` });

addEventListener('message', (e) => {
	if (e.source !== parent || e.data?.dy !== 'hub' || originSite(location.origin, e.origin) === null) return;
	const channel = new MessageChannel();
	hub.port.postMessage({ t: 'site', origin: e.origin }, [channel.port1]);
	e.source.postMessage({ dy: 'hub' }, e.origin, [channel.port2]);
});
