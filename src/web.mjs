import http from 'node:http';
import { describeModel, MODEL_PATTERN, truncateString } from './runtime.mjs';
import { ChannelError, createChannelServer } from './channel.mjs';

const MAX_PROMPT_BODY = 100_000;
const PRINCIPAL = 'web:operator';
const MAX_SEALED_BODY = 200_000;
const SEALED_PATHS = new Set(['/api/open1', '/api/open2', '/api/sealed', '/api/stream']);
// The local client runs from a file, so its origin is "null". Every answer is sealed or
// carries no information, so allowing any origin exposes nothing: a page without the
// secret cannot produce a message the server accepts.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '600',
};

// Reads a request body up to `limit` bytes. A body over the limit is discarded as it arrives and
// the request fails with a client error, so the caller can still answer it (with a bare 400).
// Only a body far past the limit gets the connection cut.
const DISCARD_LIMIT = 4_000_000;
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks = [];
        if (size > limit + DISCARD_LIMIT) {
          reject(Object.assign(new Error('Body is too large.'), { status: 413 }));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('Body is too large.'), { status: 413 }));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function send(res, status, body, extra = {}) {
  const payload = Buffer.from(body);
  res.writeHead(status, {
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
  res.end(payload);
}

// Every failure looks the same from outside: a bare 400 (the request was not acceptable, for
// whatever reason) or a bare 500 (something broke here), with no body and no content type.
// The reason is not sent, so a caller learns nothing about the service, and a refused login,
// a stale channel, a bad message, and an unknown path cannot be told apart by their answer.
function fail(res, status = 400) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status >= 500 ? 500 : 400, {
    'Content-Length': 0,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

function sendJson(res, status, body, extra = {}) {
  send(res, status, JSON.stringify(body), {
    'Content-Type': 'application/json; charset=utf-8',
    ...extra,
  });
}

export async function startWeb(coordinator, options = {}) {
  // Heimdall serves no page and no plain API. It speaks only the sealed protocol, and the
  // client is a local file (src/build-client.mjs). Sign-in is OPAQUE, so the server holds no
  // password, no hash of one, and no cookie or session store.
  const opaqueSetup = (options.opaque?.setup ?? process.env.WEB_OPAQUE_SETUP ?? '').toString().trim();
  const opaqueRecord = (options.opaque?.record ?? process.env.WEB_OPAQUE_RECORD ?? '').toString().trim();
  if (!opaqueSetup || !opaqueRecord) {
    throw new Error('WEB_OPAQUE_SETUP and WEB_OPAQUE_RECORD are required. Create them with ./set-secret.sh.');
  }
  const channelServer = await createChannelServer({ setup: opaqueSetup, record: opaqueRecord });
  const host = options.host ?? process.env.WEB_BIND ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.WEB_PORT || 8787);
  const clients = new Map();
  const attempts = new Map();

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
    for (const client of set) {
      try {
        client.send(event, data);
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
        reply: 'Commands: /sessions, /new [name], /switch <name>, /delete <name>, /current, /model [alias], /compact [focus], /cancel, /cancelall, /queue, /clearqueue, /status. Any other message is sent to Claude.',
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
      note(principal, 'user', text);
      note(principal, 'system', local.reply);
      pushSnapshot(principal);
      return { queued: false, reply: local.reply, ok: local.ok !== false, ...view(principal) };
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
    return req.socket.remoteAddress || 'unknown';
  }

  function tooManyAttempts(key) {
    const row = attempts.get(key);
    return Boolean(row && row.lockedUntil > Date.now());
  }

  // OPAQUE: a wrong secret is noticed by the client, so the server never sees a failed proof.
  // Every login start therefore counts as a guess, and a finished login gives it back.
  function refundAttempt(key) {
    const row = attempts.get(key);
    if (row && row.fails > 0) row.fails -= 1;
  }

  // Old misses stop counting after a while, and idle rows are dropped so the table cannot grow
  // without bound.
  const ATTEMPT_MEMORY_MS = 10 * 60_000;
  function pruneAttempts() {
    const t = Date.now();
    for (const [key, row] of attempts) {
      if (row.lockedUntil <= t && t - row.last > ATTEMPT_MEMORY_MS) attempts.delete(key);
    }
  }

  function recordFailure(key) {
    const t = Date.now();
    if (attempts.size > 1000) pruneAttempts();
    const row = attempts.get(key) || { fails: 0, lockedUntil: 0, last: t };
    if (t - row.last > ATTEMPT_MEMORY_MS) row.fails = 0;
    row.last = t;
    row.fails += 1;
    if (row.fails >= 8) {
      row.lockedUntil = Date.now() + 60_000;
      row.fails = 0;
    }
    attempts.set(key, row);
  }

  // Registers a live-update client (a sealed stream) and drops it on close.
  // Cleanup hangs off the response: it closes whenever the connection ends, including for
  // POST streams whose request body was already read.
  function attachClient(principal, client, res, ping) {
    let set = clients.get(principal);
    if (!set) {
      set = new Set();
      clients.set(principal, set);
    }
    if (set.size >= 8) {
      const oldest = set.values().next().value;
      set.delete(oldest);
      try { oldest.end(); } catch {}
    }
    set.add(client);
    const beat = setInterval(() => {
      try { ping(); } catch {}
    }, 20000);
    res.on('close', () => {
      clearInterval(beat);
      set.delete(client);
    });
  }

  // One operation of the sealed protocol. A channel only exists after a completed OPAQUE
  // login, so every operation here is already authenticated.
  async function sealedOperation(channel, message) {
    const body = message.body && typeof message.body === 'object' ? message.body : {};
    switch (message.op) {
      case 'logout':
        channelServer.close(channel);
        return { status: 200, body: { ok: true } };
      case 'bootstrap':
        return { status: 200, body: view(PRINCIPAL) };
      case 'prompt': {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > MAX_PROMPT_BODY) return { status: 400, body: { error: 'Message is empty or too long.' } };
        return { status: 200, body: acceptText(PRINCIPAL, text) };
      }
      default:
        return { status: 404, body: { error: 'Not found.' } };
    }
  }

  async function handleSealed(req, res, pathname) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...CORS, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      fail(res);
      return;
    }
    const plain = { 'Content-Type': 'text/plain; charset=utf-8' };
    try {
      if (pathname === '/api/open1') {
        const key = loginKey(req);
        if (tooManyAttempts(key)) throw new ChannelError(429, 'Too many attempts. Wait a minute.');
        recordFailure(key);
        sendJson(res, 200, channelServer.open1(await readBody(req, 8192)));
        return;
      }
      if (pathname === '/api/open2') {
        channelServer.open2(await readBody(req, 8192));
        refundAttempt(loginKey(req));
        sendJson(res, 200, { ok: true });
        return;
      }
      const { channel, ctr, message } = channelServer.openRequest(await readBody(req, MAX_SEALED_BODY));

      if (pathname === '/api/sealed') {
        const result = await sealedOperation(channel, message);
        send(res, 200, channelServer.sealResponse(channel, ctr, result), plain);
        return;
      }

      // /api/stream: sealed event frames, one per line, kept open.
      if (message.op !== 'events') {
        fail(res);
        return;
      }
      const stream = channelServer.openStream(channel, ctr);
      res.writeHead(200, {
        ...plain,
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
      const client = {
        send(event, data) {
          res.write(stream.seal({ e: event, d: data }));
        },
        end() {
          res.end();
        },
      };
      channel.streams.add(client);
      res.on('close', () => channel.streams.delete(client));
      attachClient(PRINCIPAL, client, res, () => client.send('ping', null));
      client.send('snapshot', view(PRINCIPAL));
    } catch (err) {
      if (!(err instanceof ChannelError)) throw err;
      fail(res);
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // The local client runs from a file, so its Origin is "null". A page on a real website
    // always carries its own origin; refuse those before they can use up sign-in attempts.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null') {
      fail(res);
      return;
    }

    for (const [name, value] of Object.entries(CORS)) res.setHeader(name, value);
    if (SEALED_PATHS.has(pathname)) {
      await handleSealed(req, res, pathname);
      return;
    }
    fail(res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      // A problem with the request (bad JSON, too large) is a 400; anything else is a 500.
      // Only the log gets the reason.
      const clientError = err && err.status >= 400 && err.status < 500;
      if (!clientError) console.error(`[web] Request failed: ${err && err.message}`);
      fail(res, clientError ? 400 : 500);
    });
  });
  // Slow or stalled clients cannot hold connections open indefinitely.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.maxConnections = 256;
  // A request that is not valid HTTP gets the same bare answer, not Node's default.
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  console.log('[web] Serving the sealed protocol only; sign in with the local client.');

  return new Promise((resolve, reject) => {
    server.once('error', reject);

    server.listen(port, host, () => {
      const address = server.address();
      console.log(`[web] Listening on http://${host}:${address.port}`);
      resolve({
        server,
        port: address.port,
        host,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
