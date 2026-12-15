// Sealed channel: application-layer encryption that does not rely on the transport.
//
// Sign-in and key agreement are one step. The operator's secret never leaves the browser:
// OPAQUE (RFC 9807, the vendored src/vendor/opaque.mjs) turns it into a mutually authenticated
// session key. An eavesdropper or a man in the middle gets one online guess per attempt and
// nothing to test offline, and the server stores only a registration record, never the secret
// or a hash of it.
//
// From the OPAQUE session key both ends derive a key per direction. Every message is then
// sealed with AES-256-GCM under a counter, and padded to 512-byte blocks. The browser half is
// src/channel-client.mjs; the two files change together.
//
//   client -> server  POST api/open1   { ke1 }          OPAQUE login request
//   server -> client  { ch, ke2 }                       server proof, checked before anything is sent
//   client -> server  POST api/open2   { ch, ke3 }      client proof; the channel now exists
//   client -> server  POST api/sealed  "<ch>.<ctr>.<sealed>"    ctr strictly increases
//   server -> client  "<sealed>"                        bound to the request counter
//   client -> server  POST api/stream  "<ch>.<ctr>.<sealed>"    then "<idx>.<sealed>\n" frames
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import * as opaque from './vendor/opaque.mjs';
import { OPAQUE_IDENTIFIERS, OPAQUE_USER } from './opaque-params.mjs';

export const PROTO = 'heimdall-sealed-v2';
const BLOCK = 512;
const CHANNEL_TTL_MS = 12 * 60 * 60 * 1000;
const PENDING_TTL_MS = 60 * 1000;
const MAX_CHANNELS = 64;
const MAX_PENDING = 64;
const text = (value) => Buffer.from(value, 'utf8');

export class ChannelError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function u64(n) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(n));
  return out;
}

export function deriveKeys(sessionKey, ch) {
  const expand = (label) => Buffer.from(hkdfSync('sha256', sessionKey, text(PROTO), Buffer.concat([text(label), text(ch)]), 32));
  return { c2s: expand('c2s'), s2c: expand('s2c'), evt: expand('evt') };
}

export function streamKey(evt, ctr) {
  return Buffer.from(hkdfSync('sha256', evt, text(PROTO), Buffer.concat([text('stream'), u64(ctr)]), 32));
}

// The plaintext is length-prefixed and zero-padded to a multiple of BLOCK bytes, so the
// size of a message only reveals a coarse bucket.
function pad(json) {
  const body = text(json);
  const total = Math.ceil((4 + body.length) / BLOCK) * BLOCK;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

function unpad(buf) {
  if (buf.length < 4 || buf.length % BLOCK !== 0) throw new ChannelError(403, 'Rejected.');
  const length = buf.readUInt32BE(0);
  if (length > buf.length - 4) throw new ChannelError(403, 'Rejected.');
  for (let i = 4 + length; i < buf.length; i++) {
    if (buf[i] !== 0) throw new ChannelError(403, 'Rejected.');
  }
  return buf.subarray(4, 4 + length).toString('utf8');
}

function nonce(counter) {
  const out = Buffer.alloc(12);
  out.writeBigUInt64BE(BigInt(counter), 4);
  return out;
}

export function sealWith(key, counter, aad, object) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(counter));
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(pad(JSON.stringify(object))), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]).toString('base64url');
}

export function openWith(key, counter, aad, sealed) {
  if (!/^[A-Za-z0-9_-]+$/.test(sealed)) throw new ChannelError(403, 'Rejected.');
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length < 16 + BLOCK) throw new ChannelError(403, 'Rejected.');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce(counter));
  decipher.setAAD(aad);
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()]);
  } catch {
    throw new ChannelError(403, 'Rejected.');
  }
  try {
    return JSON.parse(unpad(plain));
  } catch (err) {
    if (err instanceof ChannelError) throw err;
    throw new ChannelError(403, 'Rejected.');
  }
}

const aad = (direction, ch, ...counters) =>
  Buffer.concat([text(PROTO), text(direction), text(ch), ...counters.map(u64)]);

function parseJson(raw, limit) {
  if (typeof raw !== 'string' || raw.length > limit) throw new ChannelError(400, 'Bad request.');
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object') throw new Error('not an object');
    return body;
  } catch {
    throw new ChannelError(400, 'Bad request.');
  }
}

// setup and record come from ./set-secret.sh (see src/opaque-register.mjs).
export async function createChannelServer({ setup, record, now = Date.now }) {
  await opaque.ready;
  try {
    opaque.server.getPublicKey(setup);
    // A wrong record only shows up at login, so run a throwaway login to check it now.
    const probe = opaque.server.startLogin({
      serverSetup: setup,
      registrationRecord: record,
      startLoginRequest: opaque.client.startLogin({ password: 'probe' }).startLoginRequest,
      userIdentifier: OPAQUE_USER,
      identifiers: OPAQUE_IDENTIFIERS,
    });
    if (!probe.loginResponse) throw new Error('empty response');
  } catch {
    throw new Error('WEB_OPAQUE_SETUP or WEB_OPAQUE_RECORD is not valid. Create them with ./set-secret.sh.');
  }

  const channels = new Map();
  const pending = new Map();

  function prune() {
    const t = now();
    for (const [id, entry] of pending) {
      if (t - entry.created > PENDING_TTL_MS) pending.delete(id);
    }
    for (const channel of [...channels.values()]) {
      if (t - channel.created > CHANNEL_TTL_MS) close(channel);
    }
  }

  // Expired logins are also dropped on a timer, not only when someone makes a request.
  setInterval(prune, 60_000).unref();

  function close(channel) {
    channels.delete(channel.id);
    for (const stream of channel.streams) {
      try { stream.end(); } catch {}
    }
    channel.streams.clear();
  }

  // Step 1. The reply carries the server's proof; the client checks it before sending anything.
  function open1(raw) {
    prune();
    const { ke1 } = parseJson(raw, 4096);
    if (typeof ke1 !== 'string' || ke1.length > 1024) throw new ChannelError(400, 'Bad request.');
    let result;
    try {
      result = opaque.server.startLogin({
        serverSetup: setup,
        registrationRecord: record,
        startLoginRequest: ke1,
        userIdentifier: OPAQUE_USER,
        identifiers: OPAQUE_IDENTIFIERS,
      });
    } catch {
      throw new ChannelError(400, 'Bad request.');
    }
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    const ch = randomBytes(16).toString('base64url');
    pending.set(ch, { state: result.serverLoginState, created: now() });
    return { ch, ke2: result.loginResponse };
  }

  // Step 2. The client proves it knew the secret; only then does a channel exist.
  function open2(raw) {
    prune();
    const { ch, ke3 } = parseJson(raw, 4096);
    if (typeof ch !== 'string' || typeof ke3 !== 'string' || ke3.length > 1024) throw new ChannelError(400, 'Bad request.');
    const entry = pending.get(ch);
    if (!entry) throw new ChannelError(410, 'Gone.');
    pending.delete(ch);
    let sessionKey;
    try {
      sessionKey = opaque.server.finishLogin({
        serverLoginState: entry.state,
        finishLoginRequest: ke3,
        identifiers: OPAQUE_IDENTIFIERS,
      }).sessionKey;
    } catch {
      throw new ChannelError(403, 'Rejected.');
    }
    const keys = deriveKeys(Buffer.from(sessionKey, 'base64url'), ch);
    while (channels.size >= MAX_CHANNELS) close(channels.values().next().value);
    const channel = { id: ch, ...keys, last: -1, created: now(), streams: new Set() };
    channels.set(ch, channel);
    return channel;
  }

  // Opens "<ch>.<ctr>.<sealed>". The counter only advances after the message authenticates,
  // so garbage from the network cannot move it, and a replayed message is rejected.
  function openRequest(raw) {
    prune();
    const parts = String(raw).split('.');
    if (parts.length !== 3 || !/^\d{1,15}$/.test(parts[1])) throw new ChannelError(403, 'Rejected.');
    const channel = channels.get(parts[0]);
    if (!channel) throw new ChannelError(410, 'Gone.');
    const ctr = Number(parts[1]);
    if (ctr <= channel.last) throw new ChannelError(403, 'Rejected.');
    const message = openWith(channel.c2s, ctr, aad('c2s', channel.id, ctr), parts[2]);
    if (!message || typeof message !== 'object' || typeof message.op !== 'string') {
      throw new ChannelError(403, 'Rejected.');
    }
    channel.last = ctr;
    return { channel, ctr, message };
  }

  function sealResponse(channel, ctr, message) {
    return sealWith(channel.s2c, ctr, aad('s2c', channel.id, ctr), message);
  }

  function openStream(channel, ctr) {
    const key = streamKey(channel.evt, ctr);
    let index = -1;
    return {
      seal(message) {
        index += 1;
        return `${index}.${sealWith(key, index, aad('evt', channel.id, ctr, index), message)}\n`;
      },
    };
  }

  return { open1, open2, openRequest, sealResponse, openStream, close, size: () => channels.size };
}
