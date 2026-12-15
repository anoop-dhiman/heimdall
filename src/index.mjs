import path from 'node:path';
import { createCoordinator } from './runtime.mjs';
import { startWeb } from './web.mjs';

const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
const claudePath = process.env.CLAUDE_PATH || 'claude';
const sessionsDir = process.env.SESSIONS_DIR || path.join(process.env.HOME || '/home/node', '.claude');

if (!(process.env.WEB_OPAQUE_SETUP || '').trim() || !(process.env.WEB_OPAQUE_RECORD || '').trim()) {
  console.error('FATAL: no sign-in is configured. Run ./set-secret.sh and add WEB_OPAQUE_SETUP and WEB_OPAQUE_RECORD to .env');
  process.exit(1);
}

const coordinator = createCoordinator({
  workspaceDir,
  claudePath,
  sessionsFile: path.join(sessionsDir, 'web-sessions.json'),
  label: 'web',
});

let webHandle;
try {
  webHandle = await startWeb(coordinator);
} catch (err) {
  console.error('FATAL: Web UI failed to start:', err.message || err);
  process.exit(1);
}

let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n[heimdall] Received ${signal}. Stopping.`);
  coordinator.shutdown();
  Promise.race([webHandle.close(), new Promise((resolve) => setTimeout(resolve, 1500))]).finally(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
