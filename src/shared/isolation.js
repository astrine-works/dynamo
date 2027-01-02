// Site isolation: every site (registrable domain) is proxied on an origin of its
// own, a subdomain of the proxy's: https://s-bank-dcom.proxy.example for
// bank.com. The label spells the site out, so that no two sites can share one
// and nothing has to be looked up to read it back.

const CODE = { '-': 'h', '.': 'd', _: 'u', '[': 'o', ']': 'c', ':': 's' };
const CHAR = Object.fromEntries(Object.entries(CODE).map(([c, k]) => [k, c]));
const LABEL = /^s-((?:[a-z0-9]|-[hduocs])+)$/;

/** the DNS label of a site, or null where it does not fit in one */
export function siteLabel(site) {
	const label = `s-${site.replace(/[-._[\]:]/g, (c) => `-${CODE[c]}`)}`;
	return label.length <= 63 && LABEL.test(label) ? label : null;
}

/** the site a label spells, or null */
export function labelSite(label) {
	const m = LABEL.exec(label);
	return m && label.length <= 63 ? m[1].replace(/-([hduocs])/g, (_, k) => CHAR[k]) : null;
}

/** the proxy's origin for a site, under the proxy's own origin `apex` */
export function siteOrigin(apex, site) {
	const label = siteLabel(site);
	if (label === null) return null;
	const u = new URL(apex);
	return `${u.protocol}//${label}.${u.host}`;
}

/** the site whose origin under `apex` this URL or origin is on, or null */
export function originSite(apex, url) {
	let a;
	let u;
	try {
		a = new URL(apex);
		u = new URL(url);
	} catch {
		return null;
	}
	if (u.protocol !== a.protocol || !u.host.endsWith(`.${a.host}`)) return null;
	return labelSite(u.host.slice(0, -a.host.length - 1));
}

/** is `host` the site itself, or a subdomain of it? */
export const within = (host, site) => host === site || host.endsWith(`.${site}`);

/**
 * what a navigation gets that has no worker, or no hub, to answer it yet: both
 * are seen to by bridge.html (src/hub/bridge.js), and then it is asked again.
 * Naming no referrer: a reload() would name this page, and whoever sent the
 * navigation here would pass for the site itself. (By way of another URL, or
 * one with a #fragment would not be asked for at all)
 */
export const loadingPage = (base) =>
	`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Loading…</title><p id="m"></p><iframe hidden src="${base}bridge.html"></iframe><script>addEventListener('message',e=>{if(e.origin!==location.origin||e.data?.dy!=='connected')return;const[t,n]=(sessionStorage.getItem('dy-load')||'0 0').split(' ').map(Number),again=Date.now()-t<1e4?n:0;if(again>1){m.textContent='Open the app that uses this proxy, then reload.';return}sessionStorage.setItem('dy-load',Date.now()+' '+(again+1));const u=location.href;history.replaceState(null,'','?dy-loading');location.replace(u)})</script>`;
