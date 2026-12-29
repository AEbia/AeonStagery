#!/usr/bin/env -S node --import tsx
import { AppControlBridgeServer } from '../../../electron/appControlBridge';

// A separate process with the real discovery/HTTP lifecycle and a two-stage renderer startup.
const discoveryFilePath = process.env.AEON_CONTROL_BRIDGE_FILE;
if (!discoveryFilePath) throw new Error('Missing discovery file.');
const headless = process.argv.includes('--headless');
let polls = 0;
let project: unknown;
const server = new AppControlBridgeServer({
  discoveryFilePath, headless, appVersion: '1',
  async dispatch(action, payload) {
    if (action === 'status') return { ok: true, data: { ready: ++polls > 1, headless } };
    if (polls < 2) return { ok: false, error: { code: 'renderer_not_ready', message: 'Starting' } };
    if (action === 'open') {
      if (process.env.FAIL_OPEN) return { ok: false, error: { code: 'open_failed', message: 'Cannot open project' } };
      project = payload;
    }
    return { ok: true, data: { action, payload, project, discoveryFilePath, headless } };
  },
  onQuit() { void server.stop(); },
});
void server.start();
setTimeout(() => process.exit(1), 15_000).unref();
