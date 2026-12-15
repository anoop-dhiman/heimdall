import assert from 'node:assert';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createCoordinator } from '../src/runtime.mjs';
import { startWeb } from '../src/web.mjs';
import { createLocalTransport, SealedClient } from '../src/channel-client.mjs';
import { registerSecret } from '../src/opaque-register.mjs';
import * as opaque from '../src/vendor/opaque.mjs';
import { OPAQUE_IDENTIFIERS, OPAQUE_STRETCHING } from '../src/opaque-params.mjs';

const SECRET = 'correct horse battery staple';
const PROMPT_TEXT = 'SECRET-PROMPT deploy the payments service to production';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-channel-'));
const coordinator = createCoordinator({
  sessionsFile: path.join(dir, 'web-sessions.json'),
  workspaceDir: dir,
  claudePath: '/usr/bin/true',
  label: 'test',
});

// Registration: short secrets are refused, the setup can be kept while the record changes,
// and the output holds nothing that contains the secret.
await assert.rejects(registerSecret('short'), /at least 12/);
const registered = await registerSecret(SECRET);
const rotated = await registerSecret(SECRET, registered.setup);
assert.strictEqual(rotated.setup, registered.setup);
assert.notStrictEqual(rotated.record, registered.record, 'records are salted per registration');
assert.ok(!registered.setup.includes(SECRET) && !registered.record.includes(SECRET));
console.log('✅ Registration works and keeps the setup on rotation');

// The server refuses to start with half a registration, none, or a broken one.
await assert.rejects(startWeb(coordinator, { opaque: { setup: registered.setup, record: '' }, host: '127.0.0.1', port: 0 }), /WEB_OPAQUE_SETUP and WEB_OPAQUE_RECORD are required/);
await assert.rejects(startWeb(coordinator, { opaque: { setup: registered.setup, record: 'garbage' }, host: '127.0.0.1', port: 0 }), /not valid/);
console.log('✅ The server refuses to start without a valid registration');

const web = await startWeb(coordinator, { opaque: registered, host: '127.0.0.1', port: 0 });
const base = `http://127.0.0.1:${web.port}/`;

// A second server that belongs to somebody else: another setup, another secret.
const foreign = await registerSecret('some entirely different secret');
const foreignWeb = await startWeb(coordinator, { opaque: foreign, host: '127.0.0.1', port: 0 });
const foreignBase = `http://127.0.0.1:${foreignWeb.port}/`;

// Records everything that crosses the wire, and lets a test change bytes in flight.
function wire({ onRequest, onResponse } = {}) {
  const log = { requests: [], responses: [], urls: [] };
  const fetchImpl = async (url, init = {}) => {
    let body = init.body;
    if (onRequest) body = onRequest(url, body) ?? body;
    log.urls.push(new URL(url).pathname);
    log.requests.push(String(body));
    const res = await fetch(url, { ...init, body });
    if (!url.endsWith('/api/stream')) {
      const text = await res.text();
      log.responses.push(text);
      const changed = onResponse ? onResponse(url, text) ?? text : text;
      return new Response(changed, { status: res.status, headers: res.headers });
    }
    if (onResponse) {
      const replaced = onResponse(url, res);
      if (replaced) return replaced;
    }
    return res;
  };
  return { fetchImpl, log };
}

const flip = (text) => {
  const i = text.length - 5;
  return text.slice(0, i) + (text[i] === 'A' ? 'B' : 'A') + text.slice(i + 1);
};

try {
  // The server serves no page and no plain API in this mode.
  for (const p of ['/', '/markdown.mjs', '/api/login', '/api/bootstrap', '/api/events', '/api/prompt', '/api/hello']) {
    const res = await fetch(base + p.slice(1));
    assert.strictEqual(res.status, 400, `${p} should be a bare 400`);
  }
  const preflight = await fetch(base + 'api/sealed', { method: 'OPTIONS' });
  assert.strictEqual(preflight.status, 204);
  assert.strictEqual(preflight.headers.get('access-control-allow-origin'), '*');
  const junk = await fetch(base + 'api/open1', { method: 'POST', body: 'not json' });
  assert.strictEqual(junk.status, 400);
  assert.strictEqual(junk.headers.get('access-control-allow-origin'), '*');
  console.log('✅ Sealed mode serves nothing but the protocol');

  // A full session, with the wire recorded.
  const recorded = wire();
  const t = createLocalTransport({ baseUrl: base, fetchImpl: recorded.fetchImpl });
  await assert.rejects(t.request('api/bootstrap'), (err) => err.code === 'auth' && /Sign in required/.test(err.message));
  await t.request('api/login', { password: SECRET });
  const boot = await t.request('api/bootstrap');
  assert.strictEqual(boot.active.name, 'default');
  const sent = await t.request('api/prompt', { text: PROMPT_TEXT });
  assert.ok(Array.isArray(sent.messages));

  const wireText = [...recorded.log.requests, ...recorded.log.responses].join('\n');
  for (const word of [SECRET, 'correct', 'battery', 'SECRET-PROMPT', 'payments', 'default', 'messages', 'bootstrap', 'prompt']) {
    assert.ok(!wireText.includes(word), `"${word}" appeared on the wire`);
  }
  assert.ok(recorded.log.urls.every((u) => ['/api/open1', '/api/open2', '/api/sealed'].includes(u)), 'only the protocol paths are used');
  console.log('✅ Secret, prompt, and replies never appear on the wire');

  // Message sizes fall into 512-byte buckets, so short messages look alike.
  const sizes = recorded.log.requests.filter((r) => /^[A-Za-z0-9_-]+\.\d+\./.test(r)).map((r) => r.split('.')[2].length);
  assert.ok(sizes.length >= 2);
  assert.ok(sizes.every((n) => n >= 700), 'every sealed message is padded to at least one block');
  console.log('✅ Messages are padded');

  // Live events arrive sealed, in order, and reflect later changes.
  const frames = [];
  const abort = new AbortController();
  const reader = (async () => {
    for await (const frame of t.client.events(abort.signal)) {
      frames.push(frame);
      if (frame.e === 'snapshot' && frame.d.active.name === 'live-test') break;
    }
  })();
  await new Promise((r) => setTimeout(r, 300));
  await t.request('api/prompt', { text: '/new live-test' });
  let giveUp;
  await Promise.race([reader, new Promise((_, rej) => { giveUp = setTimeout(() => rej(new Error('no event frames')), 5000); })]);
  clearTimeout(giveUp);
  assert.strictEqual(frames[0].e, 'snapshot');
  assert.strictEqual(frames[0].d.active.name, 'default');
  assert.strictEqual(frames.at(-1).d.active.name, 'live-test');
  abort.abort();
  console.log('✅ Event stream delivers sealed frames');

  // Sign-out ends the channel on the server: its id and old messages are dead.
  const lastSealed = recorded.log.requests.filter((r) => /^[A-Za-z0-9_-]+\.\d+\./.test(r)).at(-1);
  await t.request('api/logout', {});
  assert.strictEqual(t.client.signedIn(), false);
  await assert.rejects(t.request('api/bootstrap'), (err) => err.code === 'auth');
  const afterLogout = await fetch(base + 'api/sealed', { method: 'POST', body: lastSealed });
  assert.strictEqual(afterLogout.status, 400);
  console.log('✅ Sign-out ends the channel');

  // Another server that does not hold this registration cannot make the client send a proof.
  const foreignWire = wire();
  const toForeign = createLocalTransport({ baseUrl: foreignBase, fetchImpl: foreignWire.fetchImpl });
  await assert.rejects(toForeign.request('api/login', { password: SECRET }), (err) => err.code === 'wrong-secret');
  assert.deepStrictEqual(foreignWire.log.urls, ['/api/open1'], 'no proof was sent to the wrong server');
  console.log('✅ The client refuses a server that is not yours, before sending a proof');

  // Wrong secret on the real server: the client notices, and sends nothing a guess could be checked against.
  const wrongWire = wire();
  const wrong = createLocalTransport({ baseUrl: base, fetchImpl: wrongWire.fetchImpl });
  await assert.rejects(wrong.request('api/login', { password: 'wrong secret entirely' }), (err) => err.code === 'wrong-secret');
  assert.deepStrictEqual(wrongWire.log.urls, ['/api/open1']);
  console.log('✅ A wrong secret is caught on the client and nothing testable is sent');

  // Raw protocol checks: a bad final message is refused, and a login completes only once.
  await opaque.ready;
  async function rawLogin(tamper) {
    const start = opaque.client.startLogin({ password: SECRET });
    const r1 = await fetch(base + 'api/open1', { method: 'POST', body: JSON.stringify({ ke1: start.startLoginRequest }) });
    assert.strictEqual(r1.status, 200);
    const reply = await r1.json();
    const fin = opaque.client.finishLogin({
      clientLoginState: start.clientLoginState,
      loginResponse: reply.ke2,
      password: SECRET,
      identifiers: OPAQUE_IDENTIFIERS,
      keyStretching: OPAQUE_STRETCHING,
    });
    let ke3 = fin.finishLoginRequest;
    if (tamper) ke3 = ke3.slice(0, -3) + (ke3.endsWith('AAA') ? 'BBB' : 'AAA');
    const body = JSON.stringify({ ch: reply.ch, ke3 });
    return { body, res: await fetch(base + 'api/open2', { method: 'POST', body }) };
  }
  const bad = await rawLogin(true);
  assert.strictEqual(bad.res.status, 400);
  const goodLogin = await rawLogin(false);
  assert.strictEqual(goodLogin.res.status, 200);
  const again = await fetch(base + 'api/open2', { method: 'POST', body: goodLogin.body });
  assert.strictEqual(again.status, 400, 'a finished login cannot be replayed');
  const invented = await fetch(base + 'api/open2', { method: 'POST', body: JSON.stringify({ ch: 'A'.repeat(22), ke3: 'AAAA' }) });
  assert.strictEqual(invented.status, 400);
  console.log('✅ Bad or repeated login messages are refused');

  // A client that has not completed a login cannot get a message accepted.
  const forged = await fetch(base + 'api/sealed', { method: 'POST', body: `${'A'.repeat(22)}.1.${'A'.repeat(900)}` });
  assert.strictEqual(forged.status, 400);
  console.log('✅ Forged channel ids are rejected');

  // Tampering with a request: rejected, and the client has to sign in again.
  let flipOnce = false;
  const tamperReq = wire({
    onRequest: (url, body) => {
      if (flipOnce && url.endsWith('/api/sealed')) {
        flipOnce = false;
        return flip(String(body));
      }
      return undefined;
    },
  });
  const tt = createLocalTransport({ baseUrl: base, fetchImpl: tamperReq.fetchImpl });
  await tt.request('api/login', { password: SECRET });
  flipOnce = true;
  await assert.rejects(tt.request('api/bootstrap'), (err) => err.code === 'auth');
  await assert.rejects(tt.request('api/bootstrap'), (err) => err.code === 'auth');
  assert.ok((await tt.request('api/login', { password: SECRET })).ok);
  console.log('✅ A request altered in flight is rejected');

  // Replay: the same bytes again are refused.
  const replayLog = wire();
  const rt = createLocalTransport({ baseUrl: base, fetchImpl: replayLog.fetchImpl });
  await rt.request('api/login', { password: SECRET });
  await rt.request('api/bootstrap');
  const captured = replayLog.log.requests.at(-1);
  const replayed = await fetch(base + 'api/sealed', { method: 'POST', body: captured });
  assert.strictEqual(replayed.status, 400);
  const [chId, , body] = captured.split('.');
  const older = await fetch(base + 'api/sealed', { method: 'POST', body: `${chId}.1.${body}` });
  assert.strictEqual(older.status, 400, 'an old counter with a new body is refused');
  console.log('✅ Replayed and reordered requests are refused');

  // Tampering with a response is detected by the client.
  const tamperRes = wire({ onResponse: (url, text) => (url.endsWith('/api/sealed') && typeof text === 'string' && tamperRes.armed ? flip(text) : undefined) });
  const rs = createLocalTransport({ baseUrl: base, fetchImpl: tamperRes.fetchImpl });
  await rs.request('api/login', { password: SECRET });
  tamperRes.armed = true;
  await assert.rejects(rs.request('api/bootstrap'), (err) => err.code === 'tamper');
  console.log('✅ A response altered in flight is detected');

  // A reply to one request cannot be passed off as the reply to another.
  const swap = wire({ onResponse: (url, text) => {
    if (!url.endsWith('/api/sealed') || typeof text !== 'string') return undefined;
    if (swap.keep) return swap.keep;
    return undefined;
  } });
  const sw = createLocalTransport({ baseUrl: base, fetchImpl: swap.fetchImpl });
  await sw.request('api/login', { password: SECRET });
  await sw.request('api/bootstrap');
  swap.keep = swap.log.responses.at(-1);
  await assert.rejects(sw.request('api/bootstrap'), (err) => err.code === 'tamper');
  console.log('✅ A reply cannot be moved to a different request');

  // A dropped event frame ends the stream.
  const dropFirst = wire({
    onResponse: (url, res) => {
      if (!url.endsWith('/api/stream') || typeof res === 'string') return undefined;
      let skipped = false;
      let pending = '';
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const stream = res.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          if (skipped) {
            controller.enqueue(chunk);
            return;
          }
          pending += decoder.decode(chunk, { stream: true });
          const nl = pending.indexOf('\n');
          if (nl === -1) return;
          skipped = true;
          controller.enqueue(encoder.encode(pending.slice(nl + 1)));
        },
      }));
      return new Response(stream, { status: res.status, headers: res.headers });
    },
  });
  const ds = createLocalTransport({ baseUrl: base, fetchImpl: dropFirst.fetchImpl });
  await ds.request('api/login', { password: SECRET });
  // The first frame (the snapshot) is removed; the next event exposes the gap.
  setTimeout(() => ds.request('api/prompt', { text: '/current' }).catch(() => {}), 300);
  await assert.rejects(
    (async () => {
      for await (const frame of ds.client.events()) void frame;
    })(),
    (err) => err.code === 'tamper'
  );
  console.log('✅ A removed event frame ends the stream');

  // Every failure is a bare 400 or 500: no body, no content type, no hint of the reason.
  const probes = [
    ['GET', '', undefined],
    ['GET', 'api/open1', undefined],
    ['PUT', 'api/sealed', 'x'],
    ['DELETE', 'api/stream', undefined],
    ['POST', 'api/unknown', 'x'],
    ['POST', 'api/open1', '{"ke1":'],
    ['POST', 'api/open1', '{"ke1":1}'],
    ['POST', 'api/open2', 'x'],
    ['POST', 'api/sealed', 'x'],
    ['POST', 'api/sealed', 'A'.repeat(22) + '.1.' + 'A'.repeat(900)],
    ['POST', 'api/stream', 'A.B.C'],
    ['POST', 'api/sealed', 'x'.repeat(250_000)],
  ];
  for (const [method, route, payload] of probes) {
    const res = await fetch(base + route, { method, body: payload });
    const text = await res.text();
    assert.strictEqual(res.status, 400, `${method} /${route} -> ${res.status}`);
    assert.strictEqual(text, '', `${method} /${route} had a body`);
    assert.strictEqual(res.headers.get('content-type'), null, `${method} /${route} had a content type`);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', 'the local client can still read the status');
  }
  const rawBadHttp = await new Promise((resolve) => {
    const socket = net.connect(web.port, '127.0.0.1', () => socket.write('NOT HTTP AT ALL\r\n\r\n'));
    let received = '';
    socket.on('data', (d) => (received += d));
    socket.on('close', () => resolve(received));
  });
  assert.match(rawBadHttp, /^HTTP\/1\.1 400 Bad Request\r\nContent-Length: 0\r\n/);
  assert.ok(!/<|html|error/i.test(rawBadHttp.split('\r\n\r\n')[1] || ''), 'invalid HTTP gets no body either');
  console.log('✅ Every error is a bare 400 with no body');

  // A page on a real website cannot use the server: its Origin is refused, and the refusals do
  // not count as sign-in attempts (so a hostile page cannot lock the owner out).
  const withOrigin = (origin, route = 'api/open1') =>
    new Promise((resolve, reject) => {
      const req = http.request(base + route, { method: 'POST', headers: origin === undefined ? {} : { Origin: origin } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, cors: res.headers['access-control-allow-origin'] }));
      });
      req.on('error', reject);
      req.end('{}');
    });
  for (let i = 0; i < 20; i += 1) {
    const refused = await withOrigin('https://evil.example');
    assert.deepStrictEqual(refused, { status: 400, cors: undefined });
  }
  assert.strictEqual((await withOrigin('null')).cors, '*', 'the file:// client (Origin: null) is let through');
  assert.strictEqual((await withOrigin(undefined)).cors, '*', 'clients that send no Origin are let through');
  const afterEvil = createLocalTransport({ baseUrl: base });
  await afterEvil.request('api/login', { password: SECRET });
  await afterEvil.request('api/logout');
  console.log('✅ Pages from other origins are refused and cannot lock the owner out');

  // Something breaking inside the server is a bare 500.
  const broken = { ...coordinator, snapshot() { throw new Error('secret internal detail /var/lib/heimdall'); } };
  Object.setPrototypeOf(broken, coordinator);
  const brokenWeb = await startWeb(broken, { opaque: registered, host: '127.0.0.1', port: 0 });
  const quiet = console.error;
  console.error = () => {};
  try {
    const bt = createLocalTransport({ baseUrl: `http://127.0.0.1:${brokenWeb.port}/` });
    await bt.request('api/login', { password: SECRET });
    const seen = [];
    bt.client.fetch = async (url, init) => {
      const res = await fetch(url, init);
      const clone = res.clone();
      seen.push({ status: res.status, text: await clone.text(), type: res.headers.get('content-type') });
      return res;
    };
    await assert.rejects(bt.request('api/bootstrap'), (err) => err.code === 'auth');
    const last = seen.at(-1);
    assert.strictEqual(last.status, 500);
    assert.strictEqual(last.text, '');
    assert.strictEqual(last.type, null);
  } finally {
    console.error = quiet;
    brokenWeb.server.closeAllConnections();
    await brokenWeb.close();
  }
  console.log('✅ An internal failure is a bare 500');

  // Guesses are limited even though the server never sees a failed proof: every login start
  // counts, and only a finished login gives its attempt back.
  const lock = createLocalTransport({ baseUrl: base });
  let last = '';
  for (let i = 0; i < 12; i++) {
    try {
      await lock.request('api/login', { password: 'wrong ' + i });
    } catch (err) {
      last = err.message;
      if (err.code === 'refused') break;
    }
  }
  assert.match(last, /refused the sign-in/);
  const stillLocked = createLocalTransport({ baseUrl: base });
  await assert.rejects(stillLocked.request('api/login', { password: SECRET }), (err) => err.code === 'refused');
  console.log('✅ Sign-in attempts are limited');
} finally {
  for (const w of [web, foreignWeb]) {
    w.server.closeAllConnections();
    await w.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
