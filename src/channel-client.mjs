// Browser half of the sealed channel. See src/channel.mjs for the protocol.
// Uses WebCrypto, fetch, and the vendored OPAQUE module, so it runs in a browser and in Node 22.
// The build step (src/build-client.mjs) inlines this file into the local client.
import * as opaque from './vendor/opaque.mjs';
import { OPAQUE_IDENTIFIERS, OPAQUE_STRETCHING } from './opaque-params.mjs';

const PROTO = 'heimdall-sealed-v2';
const BLOCK = 512;
const REFUSED = 'The server refused the sign-in. After several wrong tries it refuses for a minute.';
const ENDED = 'Your session ended. Sign in again.';
const STALL_MS = 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class SealedError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function b64uEncode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new SealedError('Bad encoding.', 'protocol');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(n) {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, n);
  return out;
}

function u64(n) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
}

async function hkdf(ikm, salt, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

function nonce(counter) {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, BigInt(counter));
  return out;
}

function pad(json) {
  const body = encoder.encode(json);
  const total = Math.ceil((4 + body.length) / BLOCK) * BLOCK;
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

function unpad(bytes) {
  if (bytes.length < 4 || bytes.length % BLOCK !== 0) throw new SealedError('Bad message.', 'protocol');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (length > bytes.length - 4) throw new SealedError('Bad message.', 'protocol');
  for (let i = 4 + length; i < bytes.length; i++) {
    if (bytes[i] !== 0) throw new SealedError('Bad message.', 'protocol');
  }
  return decoder.decode(bytes.subarray(4, 4 + length));
}

async function aesKey(bytes) {
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function sealWith(keyBytes, counter, aad, object) {
  const key = await aesKey(keyBytes);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce(counter), additionalData: aad, tagLength: 128 },
    key,
    pad(JSON.stringify(object))
  );
  return b64uEncode(new Uint8Array(sealed));
}

async function openWith(keyBytes, counter, aad, sealed) {
  const key = await aesKey(keyBytes);
  let plain;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce(counter), additionalData: aad, tagLength: 128 },
        key,
        b64uDecode(sealed)
      )
    );
  } catch {
    throw new SealedError('A message failed authentication. It was altered, replayed, or sent by someone without the session key.', 'tamper');
  }
  try {
    return JSON.parse(unpad(plain));
  } catch {
    throw new SealedError('Bad message.', 'protocol');
  }
}

const aad = (direction, ch, ...counters) => concat(encoder.encode(PROTO), encoder.encode(direction), encoder.encode(ch), ...counters.map(u64));

export class SealedClient {
  constructor({ baseUrl, fetchImpl }) {
    this.base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    this.fetch = fetchImpl || ((...args) => fetch(...args));
    this.channel = null;
    this.tail = Promise.resolve();
  }

  signedIn() {
    return this.channel !== null;
  }

  _post(path, body, signal) {
    return this.fetch(this.base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
  }

  // Serializes everything that uses the request counter, so the server sees counters in order.
  _enqueue(task) {
    const run = this.tail.then(task);
    this.tail = run.catch(() => {});
    return run;
  }

  // OPAQUE login. The secret never leaves this function: the server sees a blinded request and
  // later a proof, and the client checks the server's proof before it sends its own.
  signIn(secret) {
    return this._enqueue(() => this._signIn(secret));
  }

  async _signIn(secret) {
    if (typeof secret !== 'string' || secret.length === 0) throw new SealedError('Enter your password.', 'bad-input');
    this.channel = null;
    await opaque.ready;
    const start = opaque.client.startLogin({ password: secret });
    const first = await this._post('api/open1', JSON.stringify({ ke1: start.startLoginRequest }));
    // The server never says why. After several wrong tries it refuses for a minute.
    if (!first.ok) throw new SealedError(REFUSED, 'refused');
    let reply;
    try {
      reply = await first.json();
    } catch {
      throw new SealedError('The server did not answer like Heimdall.', 'handshake');
    }
    if (!reply || typeof reply.ch !== 'string' || typeof reply.ke2 !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(reply.ch)) {
      throw new SealedError('The server did not answer like Heimdall.', 'handshake');
    }

    let finished;
    try {
      finished = opaque.client.finishLogin({
        clientLoginState: start.clientLoginState,
        loginResponse: reply.ke2,
        password: secret,
        identifiers: OPAQUE_IDENTIFIERS,
        keyStretching: OPAQUE_STRETCHING,
      });
    } catch {
      throw new SealedError('The server did not answer like Heimdall.', 'handshake');
    }
    // Nothing has been sent that the server could test a guess against. This is a wrong
    // password, or a server that does not hold your registration.
    if (!finished) throw new SealedError('Wrong password, or this is not your Heimdall server.', 'wrong-secret');

    const second = await this._post('api/open2', JSON.stringify({ ch: reply.ch, ke3: finished.finishLoginRequest }));
    if (!second.ok) throw new SealedError(REFUSED, 'refused');

    const root = b64uDecode(finished.sessionKey);
    const expand = (label) => hkdf(root, encoder.encode(PROTO), concat(encoder.encode(label), encoder.encode(reply.ch)), 32);
    this.channel = {
      id: reply.ch,
      counter: 0,
      c2s: await expand('c2s'),
      s2c: await expand('s2c'),
      evt: await expand('evt'),
    };
  }

  async _send(op, body) {
    const channel = this.channel;
    channel.counter += 1;
    const ctr = channel.counter;
    const sealed = await sealWith(channel.c2s, ctr, aad('c2s', channel.id, ctr), { op, body });
    const res = await this._post('api/sealed', `${channel.id}.${ctr}.${sealed}`);
    if (!res.ok) {
      // The server answers every failure the same way. The channel is gone, or the message
      // was refused: either way this channel is finished.
      this.channel = null;
      throw new SealedError(ENDED, 'auth');
    }
    return openWith(channel.s2c, ctr, aad('s2c', channel.id, ctr), await res.text());
  }

  // Returns { status, body }.
  call(op, body = {}) {
    return this._enqueue(async () => {
      if (!this.channel) throw new SealedError('Sign in required.', 'auth');
      return this._send(op, body);
    });
  }

  // Yields decoded events { e, d } until the stream ends or fails. Frame indexes must
  // arrive 0, 1, 2, ... so a dropped, repeated, or reordered frame ends the stream.
  async *events(signal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal) signal.addEventListener('abort', abort);
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(abort, STALL_MS);
    };
    try {
      const { res, channel, ctr } = await this._enqueue(async () => {
        if (!this.channel) throw new SealedError('Sign in required.', 'auth');
        const channel = this.channel;
        channel.counter += 1;
        const ctr = channel.counter;
        const sealed = await sealWith(channel.c2s, ctr, aad('c2s', channel.id, ctr), { op: 'events', body: {} });
        arm();
        const res = await this._post('api/stream', `${channel.id}.${ctr}.${sealed}`, controller.signal);
        return { res, channel, ctr };
      });
      if (!res.ok || !res.body) {
        this.channel = null;
        throw new SealedError(ENDED, 'auth');
      }

      const key = await hkdf(channel.evt, encoder.encode(PROTO), concat(encoder.encode('stream'), u64(ctr)), 32);
      const reader = res.body.getReader();
      const streamDecoder = new TextDecoder();
      let buffer = '';
      let expectedIndex = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        arm();
        buffer += streamDecoder.decode(value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const dot = line.indexOf('.');
          const index = dot > 0 && /^\d{1,15}$/.test(line.slice(0, dot)) ? Number(line.slice(0, dot)) : -1;
          if (index !== expectedIndex) {
            throw new SealedError('The event stream was reordered or had frames removed.', 'tamper');
          }
          expectedIndex += 1;
          yield await openWith(key, index, aad('evt', channel.id, ctr, index), line.slice(dot + 1));
        }
        if (buffer.length > 2_000_000) throw new SealedError('Bad stream.', 'protocol');
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      controller.abort();
    }
  }
}

// What the page uses when it runs as the local client. Same shape as the page's plain
// transport: request(path, body) and subscribe(handlers, onFail).
export function createLocalTransport({ baseUrl, fetchImpl }) {
  const client = new SealedClient({ baseUrl, fetchImpl });

  async function request(path, body) {
    const op = path.replace(/^api\//, '');
    if (op === 'login') {
      await client.signIn(body && body.password);
      return { ok: true };
    }
    if (op === 'logout') {
      try {
        await client.call('logout');
      } catch {}
      client.channel = null;
      return { ok: true };
    }
    const reply = await client.call(op, body || {});
    if (reply.status >= 400) throw new Error((reply.body && reply.body.error) || 'Request failed.');
    return reply.body;
  }

  function subscribe(handlers, onFail) {
    const controller = new AbortController();
    (async () => {
      let delay = 1000;
      while (!controller.signal.aborted) {
        try {
          for await (const frame of client.events(controller.signal)) {
            delay = 1000;
            if (frame.e !== 'ping' && handlers[frame.e]) handlers[frame.e](frame.d);
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err.code === 'auth') {
            onFail(err);
            return;
          }
        }
        if (controller.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 10_000);
      }
    })();
    return { close: () => controller.abort() };
  }

  return { request, subscribe, client };
}
