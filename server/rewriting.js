// Rewriting on the server, for what no service worker sees. The text is a
// stranger's, and some takes the rewriters time that grows with the square of
// its length: it is done on threads of its own, each job with a deadline, so
// that no response holds up the server.
import { Worker } from 'node:worker_threads';

const THREADS = 2;
const DEADLINE = 5000;
const WAITING = 256;

export function createRewriting({ threads = THREADS, deadline = DEADLINE } = {}) {
	const pool = new Set(); // { worker, task }: task is the job it is at
	const waiting = [];

	function start() {
		const thread = { worker: new Worker(new URL('./rewrite-worker.js', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 512 } }), task: null };
		const finish = (settle) => {
			const { task } = thread;
			thread.task = null;
			if (task) {
				clearTimeout(task.timer);
				settle(task);
			}
			next();
		};
		// (it ran out of memory, or was stopped: another takes its place)
		const lost = (e) => {
			pool.delete(thread);
			finish((task) => task.reject(e));
		};
		thread.worker.on('message', ({ body, error }) => finish((task) => (error === undefined ? task.resolve(Buffer.from(body.buffer, body.byteOffset, body.byteLength)) : task.reject(new Error(error)))));
		thread.worker.on('error', lost);
		thread.worker.on('exit', () => lost(new Error('the rewriting thread ended')));
		thread.worker.unref();
		pool.add(thread);
		return thread;
	}

	function next() {
		while (waiting.length) {
			const thread = [...pool].find((t) => !t.task) ?? (pool.size < threads ? start() : null);
			if (!thread) return;
			const task = waiting.shift();
			thread.task = task;
			task.timer = setTimeout(() => {
				task.reject(new Error('rewriting took too long'));
				thread.worker.terminate();
			}, deadline);
			thread.worker.postMessage(task.job);
		}
	}

	return {
		/** @param {{ kind: 'script' | 'style' | 'document', body: Uint8Array, type: string, url: string, prefix: string, codec: string }} job */
		rewrite: (job) =>
			new Promise((resolve, reject) => {
				if (waiting.length >= WAITING) return reject(new Error('too much to rewrite'));
				waiting.push({ job, resolve, reject });
				next();
			}),
		close() {
			for (const task of waiting.splice(0)) task.reject(new Error('closed'));
			for (const { worker } of pool) worker.terminate();
		},
	};
}
