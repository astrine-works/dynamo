// Conduit page-side WebSocket bridge.
//
// Injected as a separate <script> before client.js when conduit is enabled.
// Self-activates: connects to the same SharedWorker the host started, and
// exposes { createWebSocket } on self.__dynamoConduit for client.js to pick up.
//
// Built as a separate dist/conduit-bridge.js file.

(function () {
	// read the conduit config from the data-dy attribute on the script that
	// loaded client.js (the next script tag) — but we're loaded first, so the
	// config is on the NEXT script's data-dy. Instead, we get the base from
	// our own src attribute.
	const scripts = document.querySelectorAll('script[src*="conduit-bridge"]');
	const me = scripts[scripts.length - 1];
	const src = me?.src || '';
	const v = typeof __CONDUIT_VERSION__ === 'string' ? __CONDUIT_VERSION__ : 'dev';
	const workerUrl = src.replace(/conduit-bridge\.js.*/, 'conduit-worker.js') + '?v=' + v;

	if (!workerUrl || typeof SharedWorker === 'undefined') return;

	var worker;
	try {
		worker = new SharedWorker(workerUrl, { type: 'module', name: 'dynamo-conduit-' + v });
	} catch (e) { return; }
	const port = worker.port;
	port.start();

	const sockets = new Map();
	let nextId = 1;

	// what epoxy takes: a string or an ArrayBuffer (a Blob has to be read first)
	function wire(d) {
		if (d instanceof Blob) return d.arrayBuffer();
		if (ArrayBuffer.isView(d)) return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
		return d;
	}

	port.addEventListener('message', function (e) {
		const msg = e.data;
		if (msg.type !== 'ws-event') return;
		const state = sockets.get(msg.id);
		if (!state) return;
		const ws = state.target;

		if (msg.event === 'open') {
			state.readyState = 1;
			var q = state.queue; state.queue = [];
			for (var i = 0; i < q.length; i++) {
				var d = q[i]; var t = d instanceof ArrayBuffer ? [d] : [];
				port.postMessage({ type: 'ws-send', id: msg.id, data: d }, t);
			}
			ws.dispatchEvent(new Event('open'));
		} else if (msg.event === 'message') {
			state.readyState = 1;
			// binary frames arrive as an ArrayBuffer; a WebSocket gives a Blob
			// unless binaryType says otherwise
			var data = msg.data;
			if (data instanceof ArrayBuffer && ws.binaryType !== 'arraybuffer') data = new Blob([data]);
			ws.dispatchEvent(new MessageEvent('message', { data: data, origin: state.origin }));
		} else if (msg.event === 'close') {
			state.readyState = 3;
			sockets.delete(msg.id);
			ws.dispatchEvent(new CloseEvent('close', { code: msg.code, reason: msg.reason, wasClean: msg.code !== 1006 }));
		} else if (msg.event === 'error') {
			ws.dispatchEvent(new Event('error'));
		}
	});

	self.__dynamoConduit = {
		createWebSocket: function (url, protocols, headers) {
			var id = nextId++;
			var target = new EventTarget();
			var origin;
			try {
				origin = new URL(url).origin;
			} catch (e) {
				origin = '';
			}
			var state = { target: target, readyState: 0, origin: origin, id: id, queue: [], tail: null };
			sockets.set(id, state);
			// one frame to the wire (or the queue until the socket opens)
			function deliver(w) {
				if (state.readyState === 0) { state.queue.push(w); return; }
				if (state.readyState !== 1) return;
				port.postMessage({ type: 'ws-send', id: id, data: w }, w instanceof ArrayBuffer ? [w] : []);
			}

			Object.defineProperties(target, {
				readyState: { get: function () { return state.readyState; }, enumerable: true },
				url: { value: url, enumerable: true },
				protocol: { value: '', writable: true, enumerable: true },
				extensions: { value: '', enumerable: true },
				binaryType: { value: 'blob', writable: true, enumerable: true },
				bufferedAmount: { value: 0, enumerable: true },
				CONNECTING: { value: 0 },
				OPEN: { value: 1 },
				CLOSING: { value: 2 },
				CLOSED: { value: 3 },
				send: {
					value: function (data) {
						// after close() a WebSocket drops what it is given: deliver() does
						var w = wire(data);
						// once a Blob is being read, later frames wait behind it
						if (w instanceof Promise) state.tail = (state.tail || Promise.resolve()).then(function () { return w; }).then(deliver);
						else if (state.tail) state.tail = state.tail.then(function () { deliver(w); });
						else deliver(w);
					},
				},
				close: {
					value: function (code, reason) {
						if (state.readyState >= 2) return;
						state.readyState = 2;
						port.postMessage({ type: 'ws-close', id: id, code: code, reason: reason });
					},
				},
				onopen: { value: null, writable: true },
				onclose: { value: null, writable: true },
				onmessage: { value: null, writable: true },
				onerror: { value: null, writable: true },
			});

			// wire on* handlers
			['open', 'close', 'message', 'error'].forEach(function (name) {
				target.addEventListener(name, function (e) {
					var handler = target['on' + name];
					if (typeof handler === 'function') handler.call(target, e);
				});
			});

			port.postMessage({ type: 'ws-open', id: id, url: url, protocols: protocols, headers: headers });
			return target;
		},
	};
})();
