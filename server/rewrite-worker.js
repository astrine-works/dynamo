// The thread server/rewriting.js runs: { kind, body, type, url, prefix, codec }
// in, the rewritten bytes out.
import { parentPort } from 'node:worker_threads';
import { readScript, readStyle } from '../src/shared/charset.js';
import { css } from '../src/shared/html.js';
import { createRewriter } from '../src/shared/rewrite.js';
import { createCodec } from '../src/shared/url.js';

// (URLs come out on the codec's stand-in origin: path form is the proxy's)
const onProxy = (s) => s.replace(/(?:http:)?\/\/dynamo\.invalid(?=\/)/g, '');

const REWRITE = {
	script(rw, { body, type, url }) {
		const source = readScript(body, type);
		return source.write(onProxy(rw.js(source.text, url))) ?? body;
	},
	style(rw, { body, type, url }) {
		const source = readStyle(body, type);
		return source.write(onProxy(css(source.text, (u) => rw.nav(u, url, 'sub'), (sel) => rw.select(sel, url)))) ?? body;
	},
	document(rw, { body, type, url }) {
		let decoder;
		try {
			decoder = new TextDecoder(/;\s*charset=["']?([^;"'\s]+)/i.exec(type)?.[1] ?? 'utf-8');
		} catch {
			decoder = new TextDecoder();
		}
		const doc = rw.document(url, { inject: '', full: true, xml: /xml/i.test(type) });
		return new TextEncoder().encode(onProxy(doc.write(decoder.decode(body)) + doc.end()));
	},
};

parentPort.on('message', (job) => {
	try {
		const rw = createRewriter(createCodec({ prefix: job.prefix, origin: 'http://dynamo.invalid', codec: job.codec }), { full: true });
		parentPort.postMessage({ body: REWRITE[job.kind](rw, job) });
	} catch (e) {
		parentPort.postMessage({ error: String(e) });
	}
});
