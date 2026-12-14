import assert from 'node:assert';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { hashPassword } from '../src/auth.mjs';
import { createCoordinator } from '../src/runtime.mjs';
import { startWeb } from '../src/web.mjs';

function request(port, { method = 'GET', path: urlPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: urlPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

function cookieHeader(setCookie) {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(raw, 'expected a Set-Cookie header');
  return raw.split(';')[0];
}

const password = 'correct horse battery';
const passwordHash = await hashPassword(password);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-web-'));
const coordinator = createCoordinator({
  sessionsFile: path.join(dir, 'web-sessions.json'),
  workspaceDir: dir,
  claudePath: 'claude',
  label: 'test',
});

const web = await startWeb(coordinator, {
  passwordHash,
  host: '127.0.0.1',
  port: 0,
  allowedLogins: [],
});

try {
  const page = await request(web.port, { path: '/' });
  assert.strictEqual(page.status, 200);
  assert.ok(page.body.includes('Sign in'));
  assert.ok(page.body.includes('Heimdall'));

  const missingHeader = await request(web.port, {
    method: 'POST',
    path: '/api/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.strictEqual(missingHeader.status, 400);

  const wrong = await request(web.port, {
    method: 'POST',
    path: '/api/login',
    headers: { 'Content-Type': 'application/json', 'X-Heimdall-Request': '1' },
    body: JSON.stringify({ password: 'nope' }),
  });
  assert.strictEqual(wrong.status, 401);

  const anon = await request(web.port, { path: '/api/bootstrap' });
  assert.strictEqual(anon.status, 401);

  const login = await request(web.port, {
    method: 'POST',
    path: '/api/login',
    headers: {
      'Content-Type': 'application/json',
      'X-Heimdall-Request': '1',
      'Tailscale-User-Login': 'ada@example.com',
    },
    body: JSON.stringify({ password }),
  });
  assert.strictEqual(login.status, 200);
  const cookie = cookieHeader(login.headers['set-cookie']);
  assert.ok(cookie.startsWith('heimdall_session='));

  const authHeaders = {
    Cookie: cookie,
    'Tailscale-User-Login': 'ada@example.com',
    'X-Heimdall-Request': '1',
    'Content-Type': 'application/json',
  };

  const created = await request(web.port, {
    method: 'POST',
    path: '/api/prompt',
    headers: authHeaders,
    body: JSON.stringify({ text: '/new k8s debug' }),
  });
  assert.strictEqual(created.status, 200);
  const createdBody = JSON.parse(created.body);
  assert.strictEqual(createdBody.active.name, 'k8s-debug');
  assert.strictEqual(createdBody.quiet, true);
  assert.ok(!createdBody.messages.some((m) => /\/new|Created and switched/.test(m.text)));

  const pinned = await request(web.port, {
    method: 'POST',
    path: '/api/prompt',
    headers: authHeaders,
    body: JSON.stringify({ text: '/model opus' }),
  });
  const pinnedBody = JSON.parse(pinned.body);
  assert.strictEqual(pinnedBody.active.model, 'opus');

  const boot = await request(web.port, {
    path: '/api/bootstrap',
    headers: { Cookie: cookie, 'Tailscale-User-Login': 'ada@example.com' },
  });
  assert.strictEqual(boot.status, 200);
  assert.strictEqual(JSON.parse(boot.body).login, 'ada@example.com');

  const mismatch = await request(web.port, {
    path: '/api/bootstrap',
    headers: { Cookie: cookie, 'Tailscale-User-Login': 'other@example.com' },
  });
  assert.strictEqual(mismatch.status, 401);

  const loggedOut = await request(web.port, {
    method: 'POST',
    path: '/api/logout',
    headers: authHeaders,
    body: '{}',
  });
  assert.strictEqual(loggedOut.status, 200);
  const after = await request(web.port, {
    path: '/api/bootstrap',
    headers: { Cookie: cookie, 'Tailscale-User-Login': 'ada@example.com' },
  });
  assert.strictEqual(after.status, 401);

  console.log('✅ Web login, session, and model tests passed');
} finally {
  await web.close();
}

const restricted = createCoordinator({
  sessionsFile: path.join(dir, 'restricted.json'),
  workspaceDir: dir,
  claudePath: 'claude',
  label: 'restricted',
});
const gated = await startWeb(restricted, {
  passwordHash,
  host: '127.0.0.1',
  port: 0,
  allowedLogins: ['ada@example.com'],
});
try {
  const denied = await request(gated.port, {
    method: 'POST',
    path: '/api/login',
    headers: {
      'Content-Type': 'application/json',
      'X-Heimdall-Request': '1',
      'Tailscale-User-Login': 'eve@example.com',
    },
    body: JSON.stringify({ password }),
  });
  assert.strictEqual(denied.status, 403);

  const allowed = await request(gated.port, {
    method: 'POST',
    path: '/api/login',
    headers: {
      'Content-Type': 'application/json',
      'X-Heimdall-Request': '1',
      'Tailscale-User-Login': 'Ada@Example.com',
    },
    body: JSON.stringify({ password }),
  });
  assert.strictEqual(allowed.status, 200);
  console.log('✅ Tailscale login allowlist tests passed');
} finally {
  await gated.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
