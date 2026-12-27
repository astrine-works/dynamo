// node bench/h2-download.mjs [MiB] [round-trip ms]
//
// Times a download through the relay from a local HTTP/2 origin, with the
// round trip simulated by a TCP proxy that holds every chunk back. Latency
// only, no bandwidth limit. Needs openssl for a throwaway certificate.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { createSecureServer } from 'node:http2';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dynamo } from '../server/index.js';

const size = Number(process.argv[2] ?? 4) * 1024 * 1024;
const rtt = Number(process.argv[3] ?? 100);
// (the certificate is this script's own)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const dir = mkdtempSync(join(tmpdir(), 'dy-bench-'));
const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
const origin = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) });
rmSync(dir, { recursive: true });

const body = Buffer.alloc(size, 'x');
origin.on('stream', (stream) => {
	stream.respond({ ':status': 200, 'content-type': 'application/octet-stream' });
	stream.end(body);
});

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const originPort = await listen(origin);

// each direction is held for half the round trip, in order
const delay = (from, to) => {
	from.on('data', (chunk) => setTimeout(() => to.write(chunk), rtt / 2));
	from.on('end', () => setTimeout(() => to.end(), rtt / 2));
	from.on('error', () => to.destroy());
};
const wire = createTcpServer((client) => {
	const server = connect(originPort, '127.0.0.1');
	delay(client, server);
	delay(server, client);
});
const wirePort = await listen(wire);

const dy = dynamo({ impersonate: false, allowPrivate: true });
const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
const port = await listen(proxy);

const fetchThrough = () =>
	new Promise((resolve, reject) => {
		const started = performance.now();
		const path = `/dynamo/r?u=${encodeURIComponent(`https://127.0.0.1:${wirePort}/`)}`;
		get({ host: '127.0.0.1', port, path, headers: { 'x-dy': encodeURIComponent('[]') } }, (res) => {
			let bytes = 0;
			res.on('data', (d) => (bytes += d.length));
			res.on('end', () => (bytes === size ? resolve(performance.now() - started) : reject(new Error(`${res.statusCode}: ${bytes} bytes`))));
		}).on('error', reject);
	});

// (the first one also connects)
const times = [];
for (let i = 0; i < 4; i++) times.push(await fetchThrough());
const [cold, ...warm] = times;
console.log(`${size / 1048576} MiB over a simulated ${rtt} ms round trip`);
console.log(`first request ${cold.toFixed(0)} ms, then ${warm.map((t) => t.toFixed(0)).join(', ')} ms`);
process.exit(0);
