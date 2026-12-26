// npm run build && node bench/static-stall.mjs [file] [ms after start]
//
// The first request a new server gets for one of its own files: how long it
// takes, how many bytes, and the longest the event loop stood still.
import { createServer, get } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { dynamo } from '../server/index.js';

const name = process.argv[2] ?? 'client.js';
const after = Number(process.argv[3] ?? 0);
const stall = monitorEventLoopDelay({ resolution: 1 });
let dy;
const server = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

stall.enable();
await sleep(50);
if (after) {
	dy = dynamo({ impersonate: false });
	await sleep(after);
	stall.reset();
}
const started = performance.now();
dy ??= dynamo({ impersonate: false });
const bytes = await new Promise((resolve, reject) => {
	get({ host: '127.0.0.1', port, path: `/dynamo/${name}`, headers: { 'accept-encoding': 'br' } }, (res) => {
		let n = 0;
		res.on('data', (d) => (n += d.length));
		res.on('end', () => (res.statusCode === 200 ? resolve(n) : reject(new Error(`status ${res.statusCode}`))));
	}).on('error', reject);
});
const took = performance.now() - started;
await sleep(20);
stall.disable();
console.log(`${name}, ${after ? `${after} ms after start` : 'at start'}: ${bytes} bytes in ${took.toFixed(0)} ms, event loop stalled at most ${(stall.max / 1e6).toFixed(0)} ms`);
process.exit(0);
