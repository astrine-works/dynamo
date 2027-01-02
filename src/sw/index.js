// dynamo's service worker: the engine (engine.js), its state and network its own.
import { createEngine } from './engine.js';

createEngine(self, { ns: '', BroadcastChannel, isolation: null });
