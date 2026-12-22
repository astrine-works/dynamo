#!/usr/bin/env node
// npx dynamo-proxy assets <dir>   copy the files a static site must serve under its base
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [cmd, dir] = process.argv.slice(2);
if (cmd !== 'assets' || !dir) {
	console.error('usage: dynamo-proxy assets <dir>   (e.g. static/dynamo or public/dynamo)');
	process.exit(1);
}

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
if (!existsSync(join(dist, 'sw.js'))) {
	console.error('dynamo-proxy: dist/ is missing; run `node build.js` in the package first');
	process.exit(1);
}
mkdirSync(dir, { recursive: true });
for (const f of ['host.js', 'sw.js', 'client.js', 'conduit-bridge.js', 'conduit-worker.js']) {
	cpSync(join(dist, f), join(dir, f));
	console.log(`${f} -> ${join(dir, f)}`);
}

// Epoxy is AGPL-3.0-only and optional: copied only if the project installed it
try {
	const req = createRequire(join(process.cwd(), 'noop.js'));
	cpSync(req.resolve('@mercuryworkshop/epoxy-tls/epoxy-bundled'), join(dir, 'epoxy.js'));
	console.log(`epoxy.js -> ${join(dir, 'epoxy.js')}  (AGPL-3.0-only)`);
} catch {
	console.log('epoxy.js skipped: @mercuryworkshop/epoxy-tls is not installed here (no conduit; the relay is used)');
}
