// dynamo, for powerMouse's bench harness (bench/contenders/dynamo -> here).
// dynamo's server runs in Node next to the host page (one origin, as its
// README sets it up), so like stompV1 and powerMouseV1 it reaches sites from
// Node with the harness DNS shim preloaded rather than through holyWisp.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const REPO = process.env.DYNAMO_REPO || join(HERE, '..', '..');
// the harness's own helpers, next to the driver that loaded this adapter
const NET = join(dirname(process.argv[1]), 'net.mjs');

export const id = 'dynamo';
export const rows = [{ row: 'dynamo', label: 'dynamo', options: {} }];
export const hostDir = join(HERE, 'host');

export async function setup() {
	if (!existsSync(join(REPO, 'dist', 'sw.js'))) execFileSync('node', ['build.js'], { cwd: REPO, stdio: 'inherit' });
}

export async function describe() {
	let sha = 'unknown';
	try {
		sha = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
	} catch {}
	return {
		repo: REPO,
		sha,
		transport: "the default, conduit: Epoxy in the browser over the Wisp endpoint of server/index.js in Node, same origin as the host page",
		config: ['codec plain, prefix /dynamo/~/, service worker /dynamo/sw.js', 'server allowPrivate on (fixtures are on 127.0.0.1), harness DNS shim preloaded'],
	};
}

// everything the default setup downloads: Epoxy is served from node_modules
export async function assets() {
	return [
		['sw.js', 'sw', join(REPO, 'dist', 'sw.js')],
		['client.js', 'client', join(REPO, 'dist', 'client.js')],
		['host.js', 'client', join(REPO, 'dist', 'host.js')],
		['conduit-worker.js', 'transport', join(REPO, 'dist', 'conduit-worker.js')],
		['epoxy.js', 'transport', fileURLToPath(import.meta.resolve('@mercuryworkshop/epoxy-tls/epoxy-bundled'))],
	].map(([name, role, file]) => ({ file, url: `/dynamo/${name}`, role }));
}

export async function start(ctx) {
	const { startProcess, waitForHttp } = await import(pathToFileURL(NET));
	const logFile = join(ctx.logDir, `dynamo-${ctx.port}.log`);
	const proc = startProcess(ctx.node, ['--require', ctx.nodeDnsShim, join(HERE, 'server.mjs'), String(ctx.port), REPO], { logFile });
	const origin = `http://127.0.0.1:${ctx.port}`;
	await Promise.race([
		waitForHttp(`${origin}/ready`, 30000),
		proc.exit.then(({ code, signal }) => {
			throw new Error(`dynamo exited ${code ?? signal}, see ${logFile}`);
		}),
	]);
	return {
		hostUrl: `${origin}/`,
		origin,
		proxyOrigin: origin,
		pids: [proc.pid],
		stop: () => proc.stop(),
	};
}
