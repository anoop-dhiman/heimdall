// Terminal client for Heimdall. It speaks the same sealed protocol as the browser client
// (src/channel-client.mjs): OPAQUE sign-in, then AES-GCM sealed requests and a sealed event
// stream. The secret is typed here, on your machine, and never leaves this process.
//
//   node src/cli.mjs [server-url] [-p "prompt"] [--allow-insecure-http]
//
// With no server URL it connects to the local instance (HEIMDALL_URL, else 127.0.0.1:8787).
//
// With no -p it is an interactive session. With -p (or a prompt piped on stdin) it sends one
// message, prints the answer on stdout, and exits. The secret comes from a hidden prompt, or
// from HEIMDALL_SECRET for scripts.
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createLocalTransport } from './channel-client.mjs';
import { normalizeServerUrl } from './build-client.mjs';

const USAGE = `Usage: ./heimdall-cli.sh [server-url] [options]

  [server-url]             Where Heimdall is reachable. Defaults to $HEIMDALL_URL, or to the
                           local instance, http://127.0.0.1:8787/.
  -p, --prompt <text>      Send one message, print the answer, and exit.
  --history <n|all>        How many earlier messages to show when a session opens, in full
                           (default 4, or $HEIMDALL_HISTORY).
  --allow-insecure-http    Allow plain http:// for a host other than this machine.
  -h, --help               Show this help.

Without -p it opens an interactive session. A prompt piped on stdin also runs once.
The secret is asked for with hidden input, or read from HEIMDALL_SECRET.

In a session: /help lists server commands, /history [n|all] shows earlier messages in full,
/exit (or Ctrl+D) leaves, /clear clears the screen. Ctrl+C leaves too. A running task keeps running on the server after you leave; run
/cancel in a session to stop it.`;

const COLOR = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
const paint = (code) => (text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const dim = paint('2');
const bold = paint('1');
const red = paint('31');
const green = paint('32');
const cyan = paint('36');

// Where `docker compose up` publishes Heimdall (127.0.0.1:8787), so no argument means "the
// local instance".
export const DEFAULT_URL = 'http://127.0.0.1:8787/';

// How many earlier messages to show: a count, or "all".
export function parseHistory(value) {
  const text = String(value).trim().toLowerCase();
  if (text === 'all') return Infinity;
  if (/^\d{1,6}$/.test(text)) return Number(text);
  throw new Error('--history takes a number or "all".');
}

export function parseArgs(argv) {
  const opts = {
    url: process.env.HEIMDALL_URL || DEFAULT_URL,
    prompt: null,
    allowInsecureHttp: false,
    help: false,
    history: process.env.HEIMDALL_HISTORY ? parseHistory(process.env.HEIMDALL_HISTORY) : 4,
  };
  let urlGiven = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--allow-insecure-http') opts.allowInsecureHttp = true;
    else if (arg === '--history') {
      if (i + 1 >= argv.length) throw new Error('--history needs a value.');
      opts.history = parseHistory(argv[++i]);
    }
    else if (arg === '-p' || arg === '--prompt') {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value.`);
      opts.prompt = argv[++i];
    } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else if (urlGiven) throw new Error('Only one server URL is allowed.');
    else {
      opts.url = arg;
      urlGiven = true;
    }
  }
  return opts;
}

function readSecret(promptText) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    // Raw mode first, so nothing typed before the prompt appears can be echoed.
    stdin.setRawMode(true);
    process.stderr.write(promptText);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buffer = [];
    const finish = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (chunk) => {
      // Arrow keys and other escape sequences arrive as one chunk starting with ESC.
      if (chunk.length > 1 && chunk[0] === '\x1b') return;
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\x04') {
          finish();
          resolve(buffer.join(''));
          return;
        }
        if (ch === '\x03') {
          finish();
          reject(new Error('Cancelled.'));
          return;
        }
        if (ch === '\x7f' || ch === '\b') buffer.pop();
        else if (ch >= ' ') buffer.push(ch);
      }
    };
    stdin.on('data', onData);
  });
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

// "14:02", or "Dec 15, 14:02" for another day.
function stamp(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (date.toDateString() === now.toDateString()) return time;
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
}

const toolLine = (tool) =>
  cyan('▸ ') + bold(tool.name) + (tool.detail ? dim('  ' + clip(String(tool.detail).replace(/\s+/g, ' '), 100)) : '');

// "45s", "2m 14s", "1h 05m".
function elapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
  return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}m`;
}

const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

export async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const baseUrl = normalizeServerUrl(opts.url, { allowInsecureHttp: opts.allowInsecureHttp });

  let once = opts.prompt;
  if (once === null && !process.stdin.isTTY) once = await readAllStdin();
  if (once !== null && !once.trim()) throw new Error('The prompt is empty.');

  let secret = process.env.HEIMDALL_SECRET || '';
  if (!secret) {
    if (!process.stdin.isTTY) {
      throw new Error('No terminal to ask for the secret. Set HEIMDALL_SECRET for non-interactive use.');
    }
    secret = await readSecret(`Secret for ${new URL(baseUrl).host}: `);
  }

  const transport = createLocalTransport({ baseUrl });
  try {
    await transport.request('api/login', { password: secret });
  } catch (err) {
    // Node reports every network failure as "fetch failed"; the reason is in err.cause.
    if (err instanceof TypeError && err.message === 'fetch failed') {
      const why = err.cause && (err.cause.code || err.cause.message);
      console.error(red(`Could not reach ${new URL(baseUrl).origin}${why ? ` (${why})` : ''}. Is Heimdall running? Try: docker compose up -d heimdall`));
    } else {
      console.error(red(err.message));
    }
    return 1;
  }
  secret = '';

  // ---- output ------------------------------------------------------------------------
  // Content (the answer) goes to stdout and chrome (tools, status) to stderr, so that
  // `heimdall-cli.sh -p ... > answer.txt` captures only the answer.
  let atLineStart = true;
  const write = (text) => {
    if (!text) return;
    process.stdout.write(text);
    atLineStart = text.endsWith('\n');
  };
  const breakLine = () => {
    if (!atLineStart) write('\n');
  };
  const chrome = (text) => {
    breakLine();
    process.stderr.write(text + '\n');
  };

  // ---- state -------------------------------------------------------------------------
  const seen = new Set();
  const keyOf = (m) => `${m.at}|${m.role}|${m.text.length}|${m.text.slice(0, 40)}`;
  let running = false;
  let streamed = '';
  let rl = null;
  let exiting = false;
  let ended = 0;
  let ready = false;
  let chain = Promise.resolve();
  let lastResult = { failed: false, canceled: false };
  const settle = { resolve: null };

  const showPrompt = () => {
    if (rl && !running && !exiting) rl.prompt(true);
  };

  function printMessage(m, { covered = '' } = {}) {
    const text = m.text || '';
    if (m.role === 'assistant') {
      const trimmed = text.trim();
      const done = covered.trim();
      if (done && (done === trimmed || done.includes(trimmed))) return;
      if (done && trimmed.startsWith(done)) {
        write(trimmed.slice(done.length));
      } else {
        if (done) chrome(dim('─'.repeat(20)));
        write(trimmed);
      }
      write('\n');
    } else if (m.role === 'system') {
      breakLine();
      process.stderr.write(dim(text) + '\n');
    }
  }

  // After a task ends, print whatever the server recorded that was not already streamed.
  async function flush(info) {
    const state = await transport.request('api/bootstrap');
    for (const m of state.messages || []) {
      const key = keyOf(m);
      if (seen.has(key)) continue;
      seen.add(key);
      if (m.role !== 'user') printMessage(m, { covered: streamed });
    }
    breakLine();
    const secs = info && info.durationSec ? ` ${info.durationSec}s` : '';
    if (info && info.canceled) chrome(dim('canceled'));
    else if (info && info.failed) chrome(red('failed') + dim(secs));
    else chrome(green('done') + dim(secs));
    streamed = '';
  }

  const handlers = {
    snapshot(state) {
      const was = running;
      running = Boolean(state.running);
      // The stream can deliver its first snapshot before the connect-time state is loaded.
      if (!ready) return;
      if (running && !was) chrome(dim('working…'));
      // The "done" event normally follows this snapshot. If the stream dropped and came back
      // just as the task ended, it never arrives, so finish the task from the snapshot.
      if (was && !running) {
        const mark = ended;
        setTimeout(() => {
          if (ended === mark && !running) handlers.done(null);
        }, 3000);
      }
    },
    tool(tool) {
      chrome(toolLine(tool));
    },
    delta(data) {
      const text = String(data.text || '');
      if (text.startsWith(streamed)) write(text.slice(streamed.length));
      else if (text !== streamed) {
        breakLine();
        write(text);
      }
      streamed = text;
    },
    done(info) {
      ended += 1;
      lastResult = { failed: Boolean(info && info.failed), canceled: Boolean(info && info.canceled) };
      chain = chain
        .then(() => flush(info))
        .catch((err) => chrome(red(err.message)))
        .then(() => {
          running = false;
          if (settle.resolve) settle.resolve();
          showPrompt();
        });
    },
  };

  let authLost = false;
  const subscription = transport.subscribe(handlers, () => {
    authLost = true;
    chrome(red('The session ended. Start the client again to sign in.'));
    if (settle.resolve) settle.resolve();
    void shutdown(1);
  });

  async function shutdown(code) {
    if (exiting) return;
    exiting = true;
    subscription.close();
    if (rl) rl.close();
    if (!authLost) {
      try {
        await Promise.race([transport.request('api/logout'), new Promise((resolve) => setTimeout(resolve, 1500))]);
      } catch {}
    }
    process.exit(code);
  }

  // Leaves without touching the server's work. If a task is running, say so.
  async function detach(code) {
    if (exiting) return;
    if (running) {
      chrome(dim('Leaving. The task keeps running on the server; start the client again to see it, or /cancel there to stop it.'));
    }
    await shutdown(code);
  }

  async function submit(text) {
    const data = await transport.request('api/prompt', { text });
    for (const m of data.messages || []) seen.add(keyOf(m));
    if (typeof data.reply === 'string') {
      // A server command answered on the spot.
      write(data.reply + '\n');
      return { immediate: true };
    }
    if (data.queued) chrome(dim(`queued (position ${data.position})`));
    running = Boolean(data.running) || running;
    return { immediate: false };
  }

  // Earlier messages, in full and as written (line breaks kept), oldest first.
  function printHistory(messages, count) {
    // slice(-0) would mean "everything", so zero is handled on its own.
    const shown = count === 0 ? [] : Number.isFinite(count) ? messages.slice(-count) : messages;
    if (shown.length === 0) return 0;
    const hidden = messages.length - shown.length;
    if (hidden > 0) chrome(dim(`… ${hidden} earlier message${hidden === 1 ? '' : 's'} not shown (/history all)`));
    for (const m of shown) {
      const who = m.role === 'user' ? 'you' : m.role === 'assistant' ? 'heimdall' : 'note';
      const label = m.role === 'user' ? bold(who) : m.role === 'assistant' ? cyan(who) : dim(who);
      chrome(`${dim('──')} ${label} ${dim(stamp(m.at))}`);
      process.stderr.write((m.role === 'system' ? dim(m.text) : m.text) + '\n');
    }
    chrome(dim('── end of history ──'));
    return shown.length;
  }

  // Joining a task that is already running: show what it has done so far, then carry on
  // live from there. The tool calls and partial text come from the server's snapshot.
  function attach(state) {
    const live = state.live || {};
    const since = live.startedAt ? ` for ${elapsed(Date.now() - live.startedAt)}` : '';
    chrome(green('●') + ' ' + bold('a task is running') + dim(since + ' · Ctrl+C leaves it running, /cancel stops it'));
    const tools = live.tools || [];
    if (tools.length >= 20) chrome(dim('(the last 20 tool calls)'));
    for (const tool of tools) chrome(toolLine(tool));
    if (live.streamedText) {
      // Set first, so the deltas that follow continue from here instead of repeating it.
      streamed = String(live.streamedText);
      write(streamed);
    }
    const queue = state.queue || [];
    if (queue.length) {
      chrome(dim(`${queue.length} more queued:`));
      queue.forEach((prompt, i) => chrome(dim(`  ${i + 1}. ${clip(String(prompt).replace(/\s+/g, ' '), 80)}`)));
    }
  }

  // ---- start up ----------------------------------------------------------------------
  const boot = await transport.request('api/bootstrap');
  for (const m of boot.messages || []) seen.add(keyOf(m));
  running = Boolean(boot.running);
  ready = true;

  if (once !== null) {
    // Ctrl+C only leaves. The task belongs to the server and keeps running.
    process.once('SIGINT', () => void detach(130));
    try {
      const { immediate } = await submit(once);
      if (!immediate) await new Promise((resolve) => { settle.resolve = resolve; });
    } catch (err) {
      chrome(red(err.message));
      await shutdown(1);
    }
    await shutdown(lastResult.failed || lastResult.canceled || authLost ? 1 : 0);
    return 0;
  }

  chrome(`${bold('Heimdall')} ${dim(new URL(baseUrl).host)}  session ${bold(boot.active?.name || 'default')}  ${dim(boot.model || '')}`);
  chrome(dim('/help for server commands · /history [n|all] · /exit or Ctrl+C to leave (a running task keeps going) · /cancel stops it'));
  printHistory(boot.messages || [], opts.history);
  if (running) attach(boot);

  rl = readline.createInterface({ input: process.stdin, output: process.stderr, prompt: bold('› '), historySize: 200 });

  // Ctrl+C clears what you were typing, and otherwise leaves. A running task is not touched:
  // it keeps going on the server, and /cancel is how you stop it.
  rl.on('SIGINT', () => {
    if (rl.line) {
      rl.write(null, { ctrl: true, name: 'u' });
      return;
    }
    void detach(0);
  });
  rl.on('close', () => void detach(0));

  // A paste arrives as many lines in a burst. Gather them into one message instead of
  // sending each line on its own.
  let burst = [];
  let burstTimer = null;
  rl.on('line', (line) => {
    burst.push(line);
    clearTimeout(burstTimer);
    burstTimer = setTimeout(() => {
      const text = burst.join('\n').trim();
      burst = [];
      handleInput(text);
    }, 30);
  });

  function handleInput(text) {
    if (!text) {
      showPrompt();
      return;
    }
    if (text === '/exit' || text === '/quit') {
      void detach(0);
      return;
    }
    if (/^\/history(\s|$)/.test(text)) {
      const arg = text.split(/\s+/)[1];
      let count;
      try {
        count = arg === undefined ? 10 : parseHistory(arg);
      } catch {
        chrome(red('Usage: /history [n|all]'));
        showPrompt();
        return;
      }
      transport.request('api/bootstrap').then(
        (state) => {
          if (printHistory(state.messages || [], count) === 0) chrome(dim('Nothing to show.'));
          showPrompt();
        },
        (err) => {
          chrome(red(err.message));
          showPrompt();
        }
      );
      return;
    }
    if (text === '/clear') {
      process.stdout.write('\x1b[2J\x1b[H');
      showPrompt();
      return;
    }
    submit(text).then(
      () => showPrompt(),
      (err) => {
        chrome(red(err.message));
        showPrompt();
      }
    );
  }

  showPrompt();
  return new Promise(() => {});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exit(code);
    },
    (err) => {
      console.error(red(err.message || String(err)));
      process.exit(1);
    }
  );
}
