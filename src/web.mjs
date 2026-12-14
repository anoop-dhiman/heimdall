import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyPassword } from './auth.mjs';
import { describeModel, MODEL_PATTERN, truncateString } from './runtime.mjs';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE = 'heimdall_session';
const MAX_LOGIN_BODY = 4096;
const MAX_PROMPT_BODY = 100_000;
const srcDir = path.dirname(fileURLToPath(import.meta.url));
const uiPath = path.join(srcDir, 'web-ui.html');
const markdownPath = path.join(srcDir, 'markdown.mjs');

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Body is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readJson(req, limit) {
  return readBody(req, limit).then((raw) => {
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw Object.assign(new Error('Expected JSON.'), { status: 400 });
    }
  });
}

function cookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function send(res, status, body, extra = {}) {
  const payload = Buffer.from(body);
  res.writeHead(status, {
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'",
    ...extra,
  });
  res.end(payload);
}

function sendJson(res, status, body, extra = {}) {
  send(res, status, JSON.stringify(body), {
    'Content-Type': 'application/json; charset=utf-8',
    ...extra,
  });
}

function cookieHeader(value, maxAge, secure) {
  const parts = [
    `${COOKIE}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.splice(2, 0, 'Secure');
  return parts.join('; ');
}

export function startWeb(coordinator, options = {}) {
  const passwordHash = options.passwordHash ?? process.env.WEB_PASSWORD_HASH;
  if (!passwordHash) {
    return Promise.reject(new Error('WEB_PASSWORD_HASH is not set.'));
  }
  const allowedLogins = options.allowedLogins ?? parseList(process.env.WEB_ALLOWED_LOGINS);
  const host = options.host ?? process.env.WEB_BIND ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.WEB_PORT || 8787);
  const secureCookie = options.secureCookie ?? process.env.WEB_SECURE_COOKIE !== '0';
  const readPage = () => fs.readFileSync(uiPath, 'utf8');
  const sessions = new Map();
  const clients = new Map();
  const attempts = new Map();

  function tailscaleLogin(req) {
    return String(req.headers['tailscale-user-login'] || '').trim().toLowerCase();
  }

  function access(req) {
    const login = tailscaleLogin(req);
    if (allowedLogins.length > 0 && !allowedLogins.includes(login)) {
      return { ok: false, status: 403, error: login ? 'This Tailscale login is not allowed.' : 'Tailscale login header is missing.' };
    }
    const principal = `web:${login || 'operator'}`;
    return { ok: true, login, principal };
  }

  function currentSession(req) {
    const id = cookies(req)[COOKIE];
    if (!id) return null;
    const record = sessions.get(id);
    if (!record) return null;
    if (record.expires <= Date.now()) {
      sessions.delete(id);
      return null;
    }
    return { id, ...record };
  }

  function requireUser(req, res) {
    const gate = access(req);
    if (!gate.ok) {
      sendJson(res, gate.status, { error: gate.error });
      return null;
    }
    const record = currentSession(req);
    if (!record || record.principal !== gate.principal) {
      sendJson(res, 401, { error: 'Sign in required.' });
      return null;
    }
    return { ...gate, sessionId: record.id };
  }

  function requireHeader(req, res) {
    if (req.headers['x-heimdall-request'] !== '1') {
      sendJson(res, 400, { error: 'Missing request header.' });
      return false;
    }
    return true;
  }

  function view(principal) {
    const snap = coordinator.snapshot(principal);
    return {
      active: snap.active,
      sessions: snap.sessions,
      messages: snap.messages,
      queue: snap.queue.map((prompt) => truncateString(prompt, 120)),
      running: snap.running,
      live: snap.live,
      model: describeModel(snap.active),
    };
  }

  function fanout(principal, event, data) {
    const set = clients.get(principal);
    if (!set || set.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of set) {
      try {
        res.write(payload);
      } catch {}
    }
  }

  function pushSnapshot(principal) {
    fanout(principal, 'snapshot', view(principal));
  }

  function note(principal, role, text) {
    coordinator.sessions.appendMessage(principal, null, { role, text });
  }

  function busy(principal) {
    return coordinator.snapshot(principal).running;
  }

  function localCommand(principal, text) {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return null;
    const body = trimmed.replace(/^\/(\S+)/, '').trim();
    const cmd = (trimmed.match(/^\/(\S+)/)?.[1] || '').split('@')[0].toLowerCase();
    const sessionsApi = coordinator.sessions;

    if (cmd === 'compact') return null;
    if (!['help', 'start', 'sessions', 'switch', 'new', 'current', 'delete', 'model', 'cancel', 'cancelall', 'queue', 'clearqueue', 'status'].includes(cmd)) {
      return null;
    }

    if (cmd === 'help' || cmd === 'start') {
      return {
        reply: 'Commands: /model [alias], /compact [focus], /cancel, /cancelall, /queue, /clearqueue, /status. Sessions are managed in the sidebar. Any other message is sent to Claude.',
      };
    }

    if (cmd === 'sessions' || cmd === 'current') {
      const snap = coordinator.snapshot(principal);
      const lines = snap.sessions.map((s) => {
        const mark = s.isActive ? 'active' : 'idle';
        return `${s.name} (${mark}, ${describeModel(s)})`;
      });
      return { reply: `Active session ${snap.active.name}.\n${lines.join('\n')}` };
    }

    if (cmd === 'switch') {
      if (busy(principal)) return { reply: 'A task is running. Cancel it before switching sessions.', ok: false };
      const name = body.split(/\s+/)[0];
      if (!name) return { reply: 'Usage: /switch <session-name>', ok: false };
      const res = sessionsApi.switch(principal, name);
      if (!res.success) return { reply: res.error, ok: false };
      return { reply: `Switched to ${res.session.name}. Model: ${describeModel(res.session)}.` };
    }

    if (cmd === 'new') {
      if (busy(principal)) return { reply: 'A task is running. Cancel it before creating a session.', ok: false };
      if (!body) {
        const name = sessionsApi.resetActiveContext(principal);
        return { reply: `Cleared the context for ${name}. The next message starts a fresh conversation.` };
      }
      const res = sessionsApi.create(principal, body);
      if (res.existed) return { reply: `Session ${res.name} already exists. Switched to it.` };
      return { reply: `Created and switched to ${res.name}.` };
    }

    if (cmd === 'delete') {
      if (busy(principal)) return { reply: 'A task is running. Cancel it before deleting a session.', ok: false };
      const name = body.split(/\s+/)[0];
      if (!name) return { reply: 'Usage: /delete <session-name>', ok: false };
      const res = sessionsApi.delete(principal, name);
      if (!res.success) return { reply: res.error, ok: false };
      return { reply: `Deleted ${name}. Active session is now ${res.activeSession}.` };
    }

    if (cmd === 'model') {
      const active = sessionsApi.getActive(principal);
      if (!body) return { reply: `Model for ${active.name}: ${describeModel(active)}. /model clear uses the env default.` };
      if (body === 'clear' || body === 'default') {
        const res = sessionsApi.setModel(principal, active.name, null);
        return { reply: `Session ${res.name} now uses ${describeModel(sessionsApi.getActive(principal))}.` };
      }
      if (!MODEL_PATTERN.test(body)) {
        return { reply: 'Model must be an alias (opus, sonnet, haiku, fable) or a model id such as gemini-4-argon[1m].' };
      }
      const res = sessionsApi.setModel(principal, active.name, body);
      return { reply: `Session ${res.name} will use ${res.model} on the next message.` };
    }

    if (cmd === 'cancel') {
      const result = coordinator.cancel(principal);
      if (!result.canceled) return { reply: 'No task is running.' };
      const extra = result.queueLength > 0 ? ` ${result.queueLength} queued message(s) will run next.` : '';
      return { reply: `Execution canceled.${extra}` };
    }

    if (cmd === 'cancelall') {
      const result = coordinator.cancelAll(principal);
      if (!result.had && result.queueCount === 0) return { reply: 'Nothing is running and the queue is empty.' };
      const parts = [];
      if (result.had) parts.push('running task canceled');
      if (result.queueCount > 0) parts.push(`${result.queueCount} queued message(s) cleared`);
      return { reply: parts.join(' and ') };
    }

    if (cmd === 'queue') {
      const queue = coordinator.snapshot(principal).queue;
      if (queue.length === 0) return { reply: 'Queue is empty.' };
      return { reply: queue.map((prompt, i) => `${i + 1}. ${truncateString(prompt, 80)}`).join('\n') };
    }

    if (cmd === 'clearqueue') {
      const count = coordinator.clearQueue(principal);
      if (count === 0) return { reply: 'Queue is already empty.' };
      return { reply: `Cleared ${count} queued message(s).` };
    }

    if (cmd === 'status') {
      const snap = coordinator.snapshot(principal);
      const sys = coordinator.systemStatus();
      return {
        reply: [
          `Task: ${snap.running ? 'running' : 'idle'}`,
          `Session: ${snap.active.name}`,
          `Model: ${describeModel(snap.active)}`,
          `Git: ${sys.gitBranch}, ${sys.gitCommit}, ${sys.gitDirty}`,
          `Kubernetes: ${sys.k8sContext}`,
          `Docker: ${sys.dockerStatus}`,
          `Queue: ${snap.queue.length}`,
        ].join('\n'),
      };
    }

    return null;
  }

  function acceptText(principal, text) {
    const local = localCommand(principal, text);
    if (local) {
      const quiet = /^\/(sessions|switch|new|current|delete)(?:@\S+)?(?:\s|$)/i.test(text.trim());
      if (!quiet) {
        note(principal, 'user', text);
        note(principal, 'system', local.reply);
      }
      pushSnapshot(principal);
      return { queued: false, reply: local.reply, quiet, ok: local.ok !== false, ...view(principal) };
    }

    const active = coordinator.sessions.getActive(principal);
    if (text.trim().startsWith('/compact') && !active.id) {
      const reply = `Session ${active.name} has no conversation to compact yet.`;
      note(principal, 'user', text);
      note(principal, 'system', reply);
      pushSnapshot(principal);
      return { queued: false, reply, ...view(principal) };
    }

    note(principal, 'user', text);
    const accepted = coordinator.submit(principal, text, {
      onStart() {
        pushSnapshot(principal);
      },
      onTool(tool) {
        fanout(principal, 'tool', { name: tool.name, detail: tool.detail });
      },
      onDelta({ text: streamed }) {
        fanout(principal, 'delta', { text: streamed });
      },
      async onDone(result) {
        if (result.canceled) return;
        if (result.spawnError) {
          note(principal, 'system', `Failed to start Claude: ${result.spawnError}`);
        } else if (result.failed) {
          const detail = result.stderr ? `\n${truncateString(result.stderr, 1000)}` : '';
          note(principal, 'system', `Claude exited with code ${result.code}.${detail}`);
        } else {
          const output = result.text || `Task completed in ${result.durationSec}s with no textual output.`;
          note(principal, 'assistant', output);
        }
      },
      onSettled(result) {
        pushSnapshot(principal);
        fanout(principal, 'done', {
          canceled: Boolean(result?.canceled),
          failed: Boolean(result?.failed),
          durationSec: result?.durationSec || null,
        });
      },
    });

    if (accepted.queued) {
      note(principal, 'system', `Queued at position ${accepted.position}.`);
    }
    pushSnapshot(principal);
    return { queued: accepted.queued, position: accepted.position, ...view(principal) };
  }

  function loginKey(req) {
    return tailscaleLogin(req) || 'local';
  }

  function tooManyAttempts(key) {
    const row = attempts.get(key);
    return Boolean(row && row.lockedUntil > Date.now());
  }

  function recordFailure(key) {
    const row = attempts.get(key) || { fails: 0, lockedUntil: 0 };
    row.fails += 1;
    if (row.fails >= 8) {
      row.lockedUntil = Date.now() + 60_000;
      row.fails = 0;
    }
    attempts.set(key, row);
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/') {
      send(res, 200, readPage(), { 'Content-Type': 'text/html; charset=utf-8' });
      return;
    }

    if (req.method === 'GET' && pathname === '/markdown.mjs') {
      send(res, 200, fs.readFileSync(markdownPath, 'utf8'), {
        'Content-Type': 'text/javascript; charset=utf-8',
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      if (!requireHeader(req, res)) return;
      const gate = access(req);
      if (!gate.ok) {
        sendJson(res, gate.status, { error: gate.error });
        return;
      }
      const key = loginKey(req);
      if (tooManyAttempts(key)) {
        sendJson(res, 429, { error: 'Too many attempts. Wait a minute.' });
        return;
      }
      const body = await readJson(req, MAX_LOGIN_BODY);
      const password = typeof body.password === 'string' ? body.password : '';
      const ok = await verifyPassword(password, passwordHash);
      if (!ok) {
        recordFailure(key);
        sendJson(res, 401, { error: 'Wrong password.' });
        return;
      }
      attempts.delete(key);
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, { principal: gate.principal, login: gate.login, expires: Date.now() + SESSION_TTL_MS });
      sendJson(res, 200, { ok: true, login: gate.login || null }, {
        'Set-Cookie': cookieHeader(id, Math.floor(SESSION_TTL_MS / 1000), secureCookie),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      if (!requireHeader(req, res)) return;
      const record = currentSession(req);
      if (record) sessions.delete(record.id);
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0, secureCookie) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      const user = requireUser(req, res);
      if (!user) return;
      sendJson(res, 200, { login: user.login || null, ...view(user.principal) });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      const user = requireUser(req, res);
      if (!user) return;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(view(user.principal))}\n\n`);
      let set = clients.get(user.principal);
      if (!set) {
        set = new Set();
        clients.set(user.principal, set);
      }
      if (set.size >= 8) {
        const oldest = set.values().next().value;
        set.delete(oldest);
        try { oldest.end(); } catch {}
      }
      set.add(res);
      const beat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch {}
      }, 20000);
      req.on('close', () => {
        clearInterval(beat);
        set.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/prompt') {
      if (!requireHeader(req, res)) return;
      const user = requireUser(req, res);
      if (!user) return;
      const body = await readJson(req, MAX_PROMPT_BODY);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        sendJson(res, 400, { error: 'Message is empty.' });
        return;
      }
      sendJson(res, 200, acceptText(user.principal, text));
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) return;
      const status = err.status || 500;
      sendJson(res, status, { error: status === 500 ? 'Request failed.' : err.message });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      console.log(`[web] Listening on http://${host}:${address.port}`);
      if (allowedLogins.length > 0) {
        console.log(`[web] Tailscale login allowlist: ${allowedLogins.join(', ')}`);
      }
      resolve({
        server,
        port: address.port,
        host,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
