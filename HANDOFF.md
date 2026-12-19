# dynamo: handoff (2026-12-18)

## What it is
A service-worker web proxy engine in `/mnt/storage/github/dynamo` (git, ~12 commits on `master`, nothing pushed).
The core idea: the SW already sees every request a controlled page makes, so URLs stay as written (only the
origin is encoded: `/dynamo/~/https:example.com/path?q#f`). JS rewriting is limited to `location`, `top`,
direct `eval`, `import.meta`, `postMessage` and `window[k]`. HTML is rewritten as a stream, byte-for-byte.
The relay is a zero-dependency Node server.

## Numbers (powerMouse bench harness, this machine)
- Fidelity **169/169**, leaks **0/80** (results: `/mnt/storage/dynamo-work/results/fid8`). STomp's published best is 159, Scramjet 120.
- Offline rewriter: dynamo ~375–445 MB/s, scramjet 3.0.0-alpha.1 65, UV 12, powerMouseV1 258 (a no-op regex). All 10 corpus outputs compile and round-trip.
- Bundle: ~38.7 KB brotli total (client 19.4, sw 14.4, host 1.4). Scramjet 861 KB, STomp 2.7 MB.
- Real sites checked by hand: YouTube watch plays (MSE/SABR), GitHub Turbo nav, Reddit (incl. its JS challenge), Wikipedia, Discord login, Twitch UI/chat/GQL, Google homepage + search (search only via the HTTP/2 upstream).

## Layout
- `src/shared/js.js`: regex-jump JS rewriter + `unrewriteJs`. `html.js`: streaming HTML rewriter (plus full mode for uncontrolled docs). `rewrite.js`: nav/unnav glue. `url.js`: codec (plain/xor). `cookie.js`: RFC 6265bis jar.
- `src/sw/index.js`: routing, header emulation (Origin/Referer/Sec-Fetch/client hints), CORS + preflight, cookies, redirects, HTML/JS bodies, internal routes `!/data`, `!/log`, `!/cookie`. `transport.js`: http + mux channels (mux kicks in automatically on HTTP/1.1).
- `src/client/`: page runtime (`index.js` env/membrane/adoption, `location.js`, `dom.js`, `net.js`, `storage.js`, `misc.js`, `blob.js`).
- `src/host/index.js`: the `Dynamo` host API. `server/index.js`: relay + static + fallback; `server/mux.js`: WebSocket mux; `server/upstream.js`: HTTP/2 upstream with HTTP/1.1 fallback per origin.
- `bench/contender/`: powerMouse harness adapter (symlinked at `/mnt/storage/dynamo-work/powerMouse/bench/contenders/dynamo`). `bench/rewrite-speed.mjs`: corpus check + speed.
- `demo/`: server + browser UI. `examples/express.mjs`.

## Run
```sh
cd /mnt/storage/github/dynamo && node build.js && npm test   # 15 tests
DY_ALLOW_PRIVATE=1 node demo/server.js 8080                     # http://localhost:8080/?url=https://example.com (&debug, &transport=http|mux)
```
Fidelity battery (headless Chrome must go through the capped runner, one at a time):
```sh
cd /mnt/storage/dynamo-work/powerMouse && /mnt/storage/gamecheck/run-capped.sh node bench/lib/driver.mjs --only dynamo --scenarios fidelity --repeats 1 --parallel 1 --chrome /home/hvtrs/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome --holywisp node_modules/holywisp/bin/linux-x64/holywisp --out /mnt/storage/dynamo-work/results/fidN
python3 /mnt/storage/dynamo-work/fails.py /mnt/storage/dynamo-work/results/fidN/results.json
```
Bench-clone patches (local only, in `/mnt/storage/dynamo-work/powerMouse`): `dist/stomp-driver.mjs` is a Playwright shim (their driver lacks `newBrowserCDPSession`), dynamo added to `bench/lib/rewrite-offline.mjs`, and scramjet 3.0.0-alpha.1 installed by hand under `bench/.contenders/scramjet/pkg` (the pinned CI tarball is gone, so scramjet's in-browser rows can't run).

Diagnostics: `/mnt/storage/dynamo-work/diag/{hang2,prof,play,timing}.mjs` (Playwright + CDP pause/profile/playback/timing).

## State (2026-12-19)
- Fidelity 169/169, leaks 0/80 (`results/fid12`). Semantics battery `bench/semantics/` (native vs proxied, 96 cases): 93 identical; the 3 left are design limits (null-proto `.location`, Proxy traps seeing `$dy$loc$`, `function location(){}`'s `.name`).
- Fixed this round: inline event handlers' `location`/`top` (unscopables), page `Function#toString` unrewritten, `$dy$` names hidden from own-key listings, blob: `<script>`/`import()` rewritten, ordinary [[Set]] for `x.location`, window-style `.top` (GPT frame walk hung tumblr/npr/cnn/aljazeera/soundcloud), HTTP/2 upstream falls back when a server negotiates no ALPN (googlevideo; broke YouTube), adoption memo keyed on documents, content-type-less navigations sniffed before injecting, opt-in `directWebSockets`.
- Site run `results/sites2` covers 37/85 (stopped by a session restart) and predates the fixes above: rerun it.
- Discord MFA "invalid code": not reproduced. Mocked-API runs, SW restarts and idle gaps all send one correct request. Discord's client retries the totp POST on 502/504/52x (`retries: 2`), so a dynamo-side 5xx after delivery would replay a used code; a bad ticket gives `MFA_INVALID_TICKET`, so "invalid code" means discord accepted the ticket. Next: the user reproduces with `?debug` and reads `/dynamo/~/!/log` (method/status/time per request) to count totp attempts.
- Turnstile/Cloudflare challenges: decided not to tune against them (bot-detection evasion).

## Known limits / decisions
- CDN bot scoring of the relay's TLS/HTTP2 fingerprint (Cloudflare on some endpoints, Akamai/Fastly news sites, Twitch Kasada playback, Discord QR gateway). **Decision: no fingerprint spoofing and no retry-on-403 protocol switching** (that's detection evasion; an attempt was blocked).
- WebRTC is fenced (no ICE), not proxied. `el.style.x = 'url(blob:…)'` via a named CSS property isn't mapped. Page SW registrations are fake and never activate.
- Chrome leaves about:blank/srcdoc/blob frames and blob workers uncontrolled. Those get "full" rewriting and the server's proxy-form fallback.

## Next steps
1. Rerun sites on the current build and fix the per-site failures that aren't fingerprint blocks.
2. Speed/memory scenarios: `--scenarios size,fixtures,first-visit,spa,memory,real` with `--only dynamo,ultraviolet,powermouse-v1`, and A/B `transport=http` vs `mux` with `diag/timing.mjs`.
3. Optional: a wisp/epoxy transport via `self.dynamoTransport` for Scramjet-style infra; a TypeScript `.d.ts`; publish.
