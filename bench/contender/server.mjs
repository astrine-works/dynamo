// The bench host for dynamo: the host page and dynamo itself on one origin.
//   node --require <dns shim> server.mjs <port> <dynamo repo>
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [port, repo] = process.argv.slice(2);
const { dynamo } = await import(pathToFileURL(join(repo, 'server/index.js')));
const dy = dynamo({ allowPrivate: true });
const host = new URL('./host/', import.meta.url);
const files = { '/': 'index.html', '/index.html': 'index.html', '/bench.js': 'bench.js' };
createServer((req, res) => {
	if (dy.handle(req, res)) return;
	const f = files[req.url.split('?')[0]];
	if (f) {
		res.writeHead(200, {
			'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8',
			'cache-control': 'no-cache',
		});
		return res.end(readFileSync(new URL(f, host)));
	}
	if (req.url === '/ready') return res.end('ok');
	res.writeHead(404).end();
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(Number(port), '127.0.0.1', () => console.log(`dynamo bench host on ${port}`));
