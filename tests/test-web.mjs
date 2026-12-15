import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createCoordinator } from '../src/runtime.mjs';
import { startWeb } from '../src/web.mjs';
import { createLocalTransport } from '../src/channel-client.mjs';
import { registerSecret } from '../src/opaque-register.mjs';

const SECRET = 'correct horse battery staple';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-web-'));
const coordinator = createCoordinator({
  sessionsFile: path.join(dir, 'web-sessions.json'),
  workspaceDir: dir,
  claudePath: 'claude',
  label: 'test',
});

// The server cannot start without a registration (no password-hash fallback exists).
await assert.rejects(startWeb(coordinator, { host: '127.0.0.1', port: 0 }), /WEB_OPAQUE_SETUP and WEB_OPAQUE_RECORD are required/);
const noEnv = { ...process.env };
delete process.env.WEB_OPAQUE_SETUP;
delete process.env.WEB_OPAQUE_RECORD;
await assert.rejects(startWeb(coordinator, { host: '127.0.0.1', port: 0, passwordHash: 'scrypt:ignored' }), /required/);
Object.assign(process.env, noEnv);

const web = await startWeb(coordinator, { opaque: await registerSecret(SECRET), host: '127.0.0.1', port: 0 });
const base = `http://127.0.0.1:${web.port}/`;

try {
  const t = createLocalTransport({ baseUrl: base });
  await t.request('api/login', { password: SECRET });

  const created = await t.request('api/prompt', { text: '/new k8s debug' });
  assert.strictEqual(created.active.name, 'k8s-debug');
  assert.ok(created.messages.some((m) => m.role === 'user' && m.text === '/new k8s debug'));
  assert.ok(created.messages.some((m) => m.role === 'system' && /Created and switched to k8s-debug/.test(m.text)));

  // Session names cannot reach Object.prototype.
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const made = await t.request('api/prompt', { text: `/new ${name}` });
    assert.strictEqual(made.active.name, `s-${name}`);
  }
  assert.strictEqual(Object.prototype.lastActiveAt, undefined);
  assert.strictEqual(({}).messages, undefined);
  await t.request('api/prompt', { text: '/switch k8s-debug' });

  const pinned = await t.request('api/prompt', { text: '/model opus' });
  assert.strictEqual(pinned.active.model, 'opus');

  assert.strictEqual((await t.request('api/bootstrap')).active.name, 'k8s-debug');

  // An empty or oversized message is refused inside the channel; the channel stays usable.
  await assert.rejects(t.request('api/prompt', { text: '   ' }), /empty or too long/);
  await assert.rejects(t.request('api/prompt', { text: 'x'.repeat(100_001) }), /empty or too long/);
  // An operation that does not exist is refused the same way.
  await assert.rejects(t.request('api/not-an-operation', {}), /Not found/);
  assert.strictEqual((await t.request('api/bootstrap')).active.name, 'k8s-debug');

  await t.request('api/logout', {});
  await assert.rejects(t.request('api/bootstrap'), (err) => err.code === 'auth');

  // The server holds no session between channels: a new sign-in sees the same chats.
  const again = createLocalTransport({ baseUrl: base });
  await again.request('api/login', { password: SECRET });
  assert.strictEqual((await again.request('api/bootstrap')).active.name, 'k8s-debug');

  console.log('✅ Web command, session, and model tests passed');
} finally {
  web.server.closeAllConnections();
  await web.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
