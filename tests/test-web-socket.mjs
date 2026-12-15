import assert from 'node:assert';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { hashPassword } from '../src/auth.mjs';
import { createCoordinator } from '../src/runtime.mjs';
import { startWeb } from '../src/web.mjs';

function get(socketPath, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: urlPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const passwordHash = await hashPassword('correct horse battery');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-sock-'));
const socketPath = path.join(dir, 'web.sock');
const coordinator = createCoordinator({
  sessionsFile: path.join(dir, 'web-sessions.json'),
  workspaceDir: dir,
  claudePath: 'claude',
  label: 'test',
});

let web;
try {
  // A stale socket file from a crashed run is replaced.
  await new Promise((resolve) => {
    const stale = net.createServer().listen(socketPath, resolve);
    stale.unref();
    // Leave the file behind without closing it cleanly.
    stale.close = () => {};
  });

  web = await startWeb(coordinator, { passwordHash, socketPath });
  assert.strictEqual(web.port, null, 'a socket server has no TCP port');
  const mode = fs.statSync(socketPath).mode & 0o777;
  assert.strictEqual(mode, 0o666, 'socket must be connectable by the proxy user');

  const page = await get(socketPath, '/');
  assert.strictEqual(page.status, 200);
  assert.ok(page.body.includes('Sign in'));
  const bootstrap = await get(socketPath, '/api/bootstrap');
  assert.strictEqual(bootstrap.status, 401, 'API requires a session over the socket too');

  await web.close();
  web = null;
  assert.ok(!fs.existsSync(socketPath), 'socket file is removed on close');

  // Anything that is not a socket is left alone.
  fs.writeFileSync(socketPath, 'keep me');
  await assert.rejects(startWeb(coordinator, { passwordHash, socketPath }), /not a socket/);
  assert.strictEqual(fs.readFileSync(socketPath, 'utf8'), 'keep me');

  console.log('✅ Web socket tests passed');
} finally {
  if (web) await web.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
