# Site isolation

> [!WARNING]
> Experimental. It isolates tabs only, has been tested in Chrome alone, and its speed has not been
> measured. Its options and behaviour may change.

Without it, every proxied site shares one browser origin: dynamo keeps their cookies and storage
apart, but a page written to attack the proxy can still reach another site's data. With it, each site
(registrable domain) is served from a subdomain of its own, `bank.com` from
`s-bank-dcom.proxy.example`, and the browser keeps them apart.

## Setting it up

```js
// server
const dy = dynamo({ isolation: 'proxy.example' }); // with the port, if it is not 443
```

```js
// host page, at https://proxy.example/
const dy = new Dynamo({ isolation: true });
```

It needs:

- **Wildcard DNS and a wildcard certificate** for `*.proxy.example`, both reaching the same server. A
  reverse proxy has to pass on `Host` or `X-Forwarded-Host`.
- **A proxy host of your own**, under a registrable domain that is not on the
  [Public Suffix List](https://publicsuffix.org/): its subdomains have to count as one site with it.
- **The host page on that host itself**, not framed by another site's page, and left open while its
  proxied pages are in use.
- If you [authenticate in front of dynamo](server.md#authenticate-in-front-of-dynamo) with a cookie,
  set `Domain=proxy.example` on it: the sites' origins ask your server too.
- A browser with `SharedWorker`, which Chrome on Android lacks. Only Chrome has been tested.

`*.localhost` names work for trying it out: `isolation: 'proxy.localhost:8080'`, and open
`http://proxy.localhost:8080/`.

## What is isolated

Each **tab** (the host page's frame, or a popup) runs on the origin of the site it is on, and moves to
another origin when it goes to another site. A site you visit cannot read what another has stored or
is signed in to.

**Frames inside a tab stay on the tab's origin.** A third-party frame, an advertisement for one, can
still reach the site that embeds it. Do not count on isolation against what a site itself embeds.

Cookies are kept per tab site, so another site's frames and requests do not carry your sign-in there,
much as with third-party cookies blocked. Embedded sign-in and silent single sign-on do not work;
sign-in by redirect or popup does.

## How it works

A `SharedWorker` on the proxy's own origin, the hub, does the work the service worker does otherwise,
separately for every site. A site's origin has a small service worker that passes requests to it over
a port. Which site a port is for comes from the origin the browser reports, so a page can only ever
get what belongs to its own site. No proxied page is ever served on the proxy's own origin.

## Differences for the host page

- `frame.element.contentWindow` is another origin's: `frame.url` and `onnavigate` report what the
  page says, limited to the site of its origin. Documents with no dynamo runtime (a PDF, an image)
  do not report.
- `dy.encode()` still returns a URL on your own host; the server redirects it to the site's.
- The first visit to a site loads a small page that installs its worker, then loads it.
- Cookies and storage from before isolation was turned on are not carried over.
- A site whose registrable name is longer than about 55 characters is refused.
- A navigation that had to wait for a worker or the hub names no referrer, so `SameSite=Strict`
  cookies are not sent with it.
