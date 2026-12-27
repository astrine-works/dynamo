// Serves the HTML examples in this folder.
//   node examples/html/server.mjs  ->  http://localhost:8080/
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { dynamo } from 'dynamo-proxy';

const dy = dynamo();
const pages = new Set(readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.html')));

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	const name = req.url.split('?')[0].slice(1) || 'index.html';
	if (!pages.has(name)) return res.writeHead(404).end('not found');
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(new URL(name, import.meta.url)));
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080, process.env.HOST || '127.0.0.1');
