import path from 'node:path';
import { createCoordinator } from './runtime.mjs';
import { startTelegram } from './bot.mjs';
import { startWeb } from './web.mjs';

const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
const claudePath = process.env.CLAUDE_PATH || 'claude';
const sessionsDir = process.env.SESSIONS_DIR || path.join(process.env.HOME || '/home/node', '.claude');

const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const webHash = (process.env.WEB_PASSWORD_HASH || '').trim();

if (!token && !webHash) {
  console.error('FATAL: Set TELEGRAM_BOT_TOKEN, WEB_PASSWORD_HASH, or both.');
  process.exit(1);
}

const shared = { workspaceDir, claudePath };
const telegramCoordinator = token
  ? createCoordinator({
      ...shared,
      sessionsFile: path.join(sessionsDir, 'telegram-sessions.json'),
      label: 'telegram',
    })
  : null;
const webCoordinator = webHash
  ? createCoordinator({
      ...shared,
      sessionsFile: path.join(sessionsDir, 'web-sessions.json'),
      label: 'web',
    })
  : null;

let bot = null;
if (telegramCoordinator) {
  const telegram = startTelegram(telegramCoordinator);
  bot = telegram.bot;
  telegram.launched.catch((err) => {
    console.error('FATAL: Bot failed to start:', err);
    process.exit(1);
  });
}

let webHandle = null;
if (webCoordinator) {
  try {
    webHandle = await startWeb(webCoordinator);
  } catch (err) {
    console.error('FATAL: Web UI failed to start:', err.message || err);
    process.exit(1);
  }
}

let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n[heimdall] Received ${signal}. Stopping.`);
  telegramCoordinator?.shutdown();
  webCoordinator?.shutdown();
  const closeWeb = webHandle ? webHandle.close() : Promise.resolve();
  Promise.race([closeWeb, new Promise((resolve) => setTimeout(resolve, 1500))]).finally(() => {
    if (bot) {
      try {
        bot.stop(signal);
      } catch {}
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
