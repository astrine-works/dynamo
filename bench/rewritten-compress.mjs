// npm run build && node bench/rewritten-compress.mjs [file.js]
//
// A script asked for without the service worker, so rewritten by the server:
// bytes sent, time, and the longest event-loop stall, for each Accept-Encoding.
// The default input is dist/client.js.
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { dynamo } from '../server/index.js';

const script = readFileSync(process.argv[2] ?? new URL('../dist/client.js', import.meta.url));
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const origin = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/javascript' }).end(script));
const up = await listen(origin);
const dy = dynamo({ impersonate: false, allowPrivate: true });
const port = await listen(createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end()));

const fetched = (ae) =>
	new Promise((resolve, reject) => {
		const headers = { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script', 'accept-encoding': ae };
		get({ host: '127.0.0.1', port, path: `/dynamo/~/http:127.0.0.1:${up}/s.js`, headers }, (res) => {
			let bytes = 0;
			res.on('data', (d) => (bytes += d.length));
			res.on('end', () => (res.statusCode === 200 ? resolve(bytes) : reject(new Error(`status ${res.statusCode}`))));
		}).on('error', reject);
	});

for (let i = 0; i < 5; i++) await fetched('identity'); // warm up
console.log(`${script.length} bytes of script, 30 requests each`);
for (const ae of ['identity', 'gzip', 'br']) {
	const stall = monitorEventLoopDelay({ resolution: 1 });
	const times = [];
	let bytes = 0;
	stall.enable();
	for (let i = 0; i < 30; i++) {
		const started = performance.now();
		bytes = await fetched(ae);
		times.push(performance.now() - started);
	}
	stall.disable();
	times.sort((a, b) => a - b);
	console.log(`${ae.padEnd(8)} ${String(bytes).padStart(7)} bytes, median ${times[15].toFixed(1)} ms, event loop stalled at most ${(stall.max / 1e6).toFixed(1)} ms`);
}
process.exit(0);
