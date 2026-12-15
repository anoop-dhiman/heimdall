import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import util from 'node:util';
import { createCoordinator } from '../src/runtime.mjs';

// Message text must never reach the logs, including when the process fails to start.
const CANARY = 'SECRET-CANARY-prompt about the production database';

const captured = [];
const originals = {};
for (const method of ['log', 'error', 'warn', 'info']) {
  originals[method] = console[method];
  console[method] = (...args) => {
    captured.push(args.map((arg) => util.inspect(arg, { depth: 8 })).join(' '));
  };
}
const restoreConsole = () => {
  for (const method of Object.keys(originals)) console[method] = originals[method];
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-log-'));

async function runOnce(claudePath) {
  const coordinator = createCoordinator({
    sessionsFile: path.join(dir, 'sessions.json'),
    workspaceDir: dir,
    claudePath,
    label: 'test',
  });
  await new Promise((resolve) => {
    coordinator.submit('web:operator', CANARY, { onSettled: resolve });
  });
}

try {
  await runOnce('/nonexistent/claude'); // the process fails to start (ENOENT)
  await runOnce('/usr/bin/true'); // starts and exits at once

  restoreConsole();
  const text = captured.join('\n');
  assert.ok(text.includes('Spawning'), 'expected the spawn line to be logged');
  assert.ok(text.includes('<prompt: '), 'expected the prompt to be replaced by its length');
  assert.ok(text.includes('ENOENT'), 'expected the failed start to be logged');
  assert.ok(!text.includes('SECRET-CANARY'), 'prompt text appeared in the logs:\n' + text);
  console.log('✅ Logging redaction tests passed');
} finally {
  restoreConsole();
  fs.rmSync(dir, { recursive: true, force: true });
}
