// node demo/server.js [port]  -> http://localhost:8080
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dynamo } from '../server/index.js';

const port = Number(process.argv[2] || process.env.PORT || 8080);
const dy = dynamo({ allowPrivate: !!process.env.DY_ALLOW_PRIVATE, watch: true, impersonate: process.env.DY_IMPERSONATE !== '0' });
const page = new URL('./index.html', import.meta.url);
const epoxyDir = new URL('../node_modules/@mercuryworkshop/epoxy-tls/full/', import.meta.url);

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	const path = req.url.split('?')[0];
	if (path === '/' || path === '/index.html') {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
		return res.end(readFileSync(page));
	}
	if (path.startsWith('/epoxy/')) {
		const file = new URL(path.slice(7), epoxyDir);
		if (existsSync(file)) {
			const ct = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
			res.writeHead(200, { 'content-type': ct, 'cache-control': 'public, max-age=3600', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' });
			return res.end(readFileSync(file));
		}
	}
	res.writeHead(404).end('not found');
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(port, () => console.log(`dynamo demo on http://localhost:${port}/`));
