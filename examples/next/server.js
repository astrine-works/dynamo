// Next.js needs a custom server for dynamo's WebSockets.
import { createServer } from 'node:http';
import next from 'next';
import { dynamo } from 'dynamo-proxy';

const port = Number(process.env.PORT || 3000);
const app = next({ dev: process.env.NODE_ENV !== 'production', port });
await app.prepare();
const handle = app.getRequestHandler();
const upgrade = app.getUpgradeHandler();
const dy = dynamo();

createServer((req, res) => dy.handle(req, res) || handle(req, res))
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || upgrade(req, socket, head))
	.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`http://localhost:${port}/`));
