# dynamo documentation

dynamo is a web proxy engine built on a service worker. You mount a Node handler on your server,
load one script in a page, and point an iframe at any URL.

| Read this | When you want to |
|---|---|
| [Getting started](getting-started.md) | get a proxy running and embed it in your own page |
| [Page API](page-api.md) | configure `new Dynamo()` and drive frames |
| [Server](server.md) | configure `dynamo()`, restrict access, understand the routes |
| [Transports](transports.md) | choose how requests leave: conduit or the relay, TLS fingerprints, WebSockets, WebRTC |
| [Deployment](deployment.md) | run it on the internet: HTTPS, reverse proxies, UDP, security |
| [Troubleshooting](troubleshooting.md) | find out why something fails, and what is known not to work |
| [How it works](how-it-works.md) | understand the design, or work on dynamo itself |
