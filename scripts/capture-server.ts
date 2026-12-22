// Capture server for scripts/record-demo.mjs: the normal local server (same core, same validation,
// same in-memory store), except its clock is the page's virtual clock. Every API call of a capture
// run carries ?__now=<virtual epoch ms>; the fog field ages with the recording, not the wall clock.
// Serves the built app from dist/web. Usage: npx tsx scripts/capture-server.ts [port]
import { createCore } from '../server/src/core.js';
import { jsonLog, wireFromEnv } from '../server/src/env.js';
import { EventBus, startServer } from '../server/src/main.js';
import { MemoryStore } from '../server/src/store.js';

let virtualNow = Date.UTC(2026, 11, 20, 0, 10, 0);
const now = () => virtualNow;

const wiring = wireFromEnv({ ...process.env, AWS_REGION: '', DHUNDH_TABLE: '' });
const bus = new EventBus();
const inner = createCore({
  ...wiring, store: new MemoryStore(now), now, onTransitions: (t) => bus.publish(t), log: jsonLog,
});
const core = {
  async handle(req: Parameters<typeof inner.handle>[0]) {
    const v = Number(req.query?.get('__now'));
    if (Number.isFinite(v) && v > 0) virtualNow = Math.max(virtualNow, v);
    return inner.handle(req);
  },
};
startServer({ port: Number(process.argv[2] ?? 8790), core, bus, tickMs: 3_600_000 });
