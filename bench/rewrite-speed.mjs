// Offline rewriter throughput over powerMouse's pinned script corpus.
//   node bench/rewrite-speed.mjs <corpus-cache-dir> [path/to/powerMouse/bench/lib/scripts.mjs]
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { rewriteJs, unrewriteJs } from '../src/shared/js.js';

const [cache, scriptsLib] = process.argv.slice(2);
const { ensureScripts } = await import(pathToFileURL(scriptsLib));
const list = await ensureScripts(cache);
const compiles = (text, module) => {
	try {
		if (module) new vm.SourceTextModule(text);
		else vm.compileFunction(text);
		return null;
	} catch (e) {
		return e.message;
	}
};
let totalBytes = 0;
const scripts = [];
for (const e of list) {
	const text = await readFile(e.file, 'utf8');
	scripts.push({ ...e, text });
	totalBytes += text.length;
}
// correctness
for (const s of scripts) {
	const out = rewriteJs(s.text);
	const err = compiles(out, s.module);
	const back = unrewriteJs(out) === s.text;
	const edits = (out.match(/\$dy\$/g) || []).length;
	console.log(`${s.id.padEnd(16)} ${(s.text.length / 1e6).toFixed(2)} MB  edits ${String(edits).padStart(5)}  ${err ? 'BROKEN: ' + err : 'compiles'}  ${back ? 'roundtrip' : 'NO ROUNDTRIP'}`);
}
// speed
for (let r = 0; r < 3; r++) for (const s of scripts) rewriteJs(s.text);
const runs = [];
for (let r = 0; r < 7; r++) {
	globalThis.gc?.();
	const t0 = performance.now();
	for (const s of scripts) rewriteJs(s.text);
	runs.push(performance.now() - t0);
}
runs.sort((a, b) => a - b);
const ms = runs[3];
console.log(`\ncorpus ${(totalBytes / 1e6).toFixed(1)} MB, median ${ms.toFixed(1)} ms => ${(totalBytes / 1e6 / (ms / 1000)).toFixed(0)} MB/s`);
