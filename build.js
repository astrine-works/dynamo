// node build.js [--dev]
import { build } from 'esbuild';
import { mkdirSync, statSync } from 'node:fs';
import { brotliCompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const dev = process.argv.includes('--dev');
mkdirSync('dist', { recursive: true });
const common = {
	bundle: true,
	minify: !dev,
	sourcemap: dev ? 'inline' : false,
	target: ['chrome110', 'firefox115', 'safari16'],
	legalComments: 'none',
	logLevel: 'warning',
};
await Promise.all([
	build({ ...common, entryPoints: ['src/client/index.js'], outfile: 'dist/client.js', format: 'iife' }),
	build({ ...common, entryPoints: ['src/sw/index.js'], outfile: 'dist/sw.js', format: 'iife' }),
	build({ ...common, entryPoints: ['src/host/index.js'], outfile: 'dist/host.js', format: 'iife' }),
	build({ ...common, entryPoints: ['src/host/index.js'], outfile: 'dist/host.mjs', format: 'esm' }),
]);
let total = 0;
for (const f of ['client.js', 'sw.js', 'host.js']) {
	const b = readFileSync(`dist/${f}`);
	const br = brotliCompressSync(b).length;
	total += br;
	console.log(`dist/${f.padEnd(10)} ${(statSync(`dist/${f}`).size / 1024).toFixed(1).padStart(6)} KB  ${(br / 1024).toFixed(1).padStart(5)} KB brotli`);
}
console.log(`total ${(total / 1024).toFixed(1)} KB brotli`);
