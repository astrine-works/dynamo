// bridge.html, on a site's origin: it registers the site's worker (sw.js here)
// and gets it a port to the hub, through hub.html on the proxy's own origin. The
// host page keeps one of these for every site in use, and a navigation that had
// nobody to answer it holds one while it connects.
const apex = `${location.protocol}//${location.host.slice(location.host.indexOf('.') + 1)}`;
const base = location.pathname.replace(/[^/]*$/, '');

const frame = document.createElement('iframe');
frame.hidden = true;
const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
frame.src = `${apex}${base}hub.html`;
document.documentElement.append(frame);

const registered = (async () => {
	const reg = await navigator.serviceWorker.register(`${base}site-sw.js`, { scope: `${base}~/`, updateViaCache: 'none' });
	const sw = reg.installing || reg.waiting || reg.active;
	if (sw.state !== 'activated') await new Promise((resolve) => sw.addEventListener('statechange', () => sw.state === 'activated' && resolve()));
	return reg;
})();

const ask = async () => {
	await Promise.all([loaded, registered]);
	frame.contentWindow.postMessage({ dy: 'hub' }, apex);
};

addEventListener('message', async (e) => {
	if (e.source !== frame.contentWindow || e.origin !== apex || e.data?.dy !== 'hub' || !e.ports[0]) return;
	(await registered).active.postMessage({ dy: 'hub' }, [e.ports[0]]);
});

navigator.serviceWorker.addEventListener('message', (e) => {
	if (e.data?.dy === 'hub?') ask();
	// (the loading page above, or the host: nothing secret, whichever it is)
	else if (e.data?.dy === 'hub-ok') parent.postMessage({ dy: 'connected' }, '*');
});
navigator.serviceWorker.startMessages();
ask();
