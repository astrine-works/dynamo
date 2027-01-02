# Deployment

## Checklist

- [ ] HTTPS. Service workers do not register without it.
- [ ] [Access control](server.md#access-control). Without it you are running an open proxy.
- [ ] `allowPrivate` off (the default).
- [ ] A **dedicated host name** for the proxy (see [below](#use-a-separate-origin)).
- [ ] WebSocket upgrades forwarded.
- [ ] UDP 3478 open and `turn.externalIp` set, or `turn: false`.
- [ ] `npm install @mercuryworkshop/epoxy-tls` succeeded, if you want conduit (or
      [`libcurl.js`](transports.md#libcurljs)).
- [ ] curl-impersonate installed, if sites reject the relay.

## Use a separate origin

Every proxied site runs on **your** origin. dynamo isolates them from each other and from you by
rewriting and by hooking the DOM, not with the browser's own origin boundary. So:

- Put the proxy on its own subdomain, with nothing else of value on it.
- Do not keep your application's session in `localStorage` or in script-readable cookies there.
- Make your authentication cookie `HttpOnly` and `Secure`.

[Site isolation](isolation.md) puts each proxied site on an origin of its own, given wildcard DNS and
a wildcard certificate. What this does not protect against is listed under
[known limitations](troubleshooting.md#known-limitations).

## Behind a reverse proxy

The proxy in front must forward WebSocket upgrades, keep the `Host` header (WebSockets are refused
[without it](server.md#websockets-from-other-origins)), not buffer responses, and
accept long request headers (in relay mode, a request's headers, cookies included, travel to your
server inside one header).

### Caddy

```
proxy.example.com {
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
```

Caddy handles certificates, HTTP/2 and upgrades by itself.

### nginx

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' ''; }

server {
	listen 443 ssl;
	http2 on;
	server_name proxy.example.com;
	ssl_certificate     /etc/letsencrypt/live/proxy.example.com/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/proxy.example.com/privkey.pem;

	large_client_header_buffers 4 64k;   # long proxied URLs and headers
	client_max_body_size 0;              # uploads

	location / {
		proxy_pass http://127.0.0.1:8080;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header Upgrade $http_upgrade;
		proxy_set_header Connection $connection_upgrade;
		proxy_buffering off;             # streaming pages, video, server-sent events
		proxy_request_buffering off;
		proxy_buffer_size 64k;           # sites with large response headers
		proxy_read_timeout 1h;           # idle WebSockets
		proxy_send_timeout 1h;
	}
}
```

Node itself refuses request headers over 16 KB with a `431`. If you see that with sites that set many
cookies, start it with `node --max-http-header-size=65536 server.js`.

Use HTTP/2 or HTTP/3 towards the browser. Proxied pages make hundreds of requests, and HTTP/1.1's six
connections per host are the first thing to hurt.

### CDNs and tunnels

They work for HTTP and WebSockets. Two exceptions:

- **WebRTC** needs UDP to reach your machine directly. Behind a CDN or HTTP tunnel, either use your
  own TURN server, use `webrtc: { direct: true }`, or set `turn: false`. See [WebRTC](transports.md#webrtc).
- **Caching**: do not add rules that cache `<base>r`, `<base>~/` or `<base>sw.js`.

## Capacity

- The server does no rewriting for normal page loads; that happens in the visitor's browser.
- Under conduit it only moves bytes. Under the relay it also parses and forwards HTTP.
- curl-impersonate starts a process per request (24 waiting for an answer at once, 256 in all; beyond
  that Node makes the request), which is the most expensive mode.
- A request body is held in memory until it is sent on, up to [`maxBody`](server.md#options). Set a
  lower limit there or in the reverse proxy if strangers can reach the server.
- Bandwidth is the real cost: every byte of every proxied site, video included, crosses your server.
- One Wisp connection carries at most 2048 streams.

State lives in the process only for the sealed relay's key, the TURN secret and open connections, so
you can run several instances behind a load balancer for HTTP and WebSockets: give them all the same
[`secret`](server.md#options). TURN credentials are only valid on the
instance that issued them: with several instances, use `turn: false` or an external TURN server.

## Upgrading

```sh
npm update dynamo-proxy   # then restart the server
```

`sw.js` is never cached without revalidation, and a new worker takes over immediately (in-flight
requests of the old one get five seconds). Open proxied pages keep their old in-page runtime until
they are reloaded. Visitors keep their cookies and storage.

### To 0.8

- Rebuild (`npm run build`) and restart the server together: a new service worker needs the new server.
- Servers behind one load balancer need the same [`secret`](server.md#options), or they refuse each
  other's clients.
- Pages on other sites that load proxied URLs (`<img src="https://proxy.example/dynamo/~/…">`) are
  answered `403`: name them in [`origins`](server.md#websockets-from-other-origins).

### To 0.7

- Node 22 or newer is required.
- A reverse proxy has to pass on `Host` or `X-Forwarded-Host`, or WebSockets are answered `403`. Pages
  on other sites that use your server need [`origins`](server.md#websockets-from-other-origins).
- Sites on the same machine as dynamo are refused unless
  [`allowPrivate`](server.md#private-addresses) is set, which allows every other private address too.
- Request bodies are limited to 256 MB: raise or lower it with [`maxBody`](server.md#options).
- Ports that browsers block, such as 25, are refused.
- A [`filter`](server.md#access-control) that returns a promise now refuses everything. It used to
  allow everything.
- The demo and the examples listen on 127.0.0.1 unless `HOST` is set.
