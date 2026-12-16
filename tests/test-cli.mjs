import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoordinator } from '../src/runtime.mjs';
import { startWeb } from '../src/web.mjs';
import { registerSecret } from '../src/opaque-register.mjs';
import { parseArgs, parseHistory, DEFAULT_URL } from '../src/cli.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const SECRET = 'correct horse battery staple';

// Argument parsing.
assert.deepStrictEqual(
  { ...parseArgs(['https://x.example/h/', '-p', 'hello']), url: undefined },
  { url: undefined, prompt: 'hello', allowInsecureHttp: false, help: false, history: 4 }
);
// No URL means the local instance, unless HEIMDALL_URL says otherwise.
{
  const saved = process.env.HEIMDALL_URL;
  delete process.env.HEIMDALL_URL;
  assert.strictEqual(parseArgs([]).url, DEFAULT_URL);
  assert.strictEqual(DEFAULT_URL, 'http://127.0.0.1:8787/');
  process.env.HEIMDALL_URL = 'https://env.example/h/';
  assert.strictEqual(parseArgs([]).url, 'https://env.example/h/');
  assert.strictEqual(parseArgs(['https://arg.example/h/']).url, 'https://arg.example/h/');
  assert.throws(() => parseArgs(['https://a.example/', 'https://b.example/']), /Only one/);
  if (saved === undefined) delete process.env.HEIMDALL_URL;
  else process.env.HEIMDALL_URL = saved;
}
assert.throws(() => parseArgs(['-p']), /needs a value/);
assert.strictEqual(parseArgs(['--history', '12']).history, 12);
assert.strictEqual(parseArgs(['--history', 'ALL']).history, Infinity);
assert.strictEqual(parseHistory('0'), 0);
for (const bad of ['-1', 'few', '', '1e3']) assert.throws(() => parseHistory(bad), /number or "all"/, `rejects ${bad}`);
assert.throws(() => parseArgs(['--history']), /needs a value/);
assert.throws(() => parseArgs(['--nope']), /Unknown option/);
assert.throws(() => parseArgs(['https://a.example/', 'https://b.example/']), /Only one/);
console.log('✅ CLI arguments are parsed strictly');

// A stand-in for the `claude` binary: streams some text, uses one tool, and returns a result.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cli-'));
const fakeClaude = path.join(dir, 'claude');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'kubectl get pods' } }] } });
if (String(process.argv[3]).includes('slow')) await new Promise((r) => setTimeout(r, 3000));
out({ type: 'stream_event', event: { delta: { text: 'All pods ' } } });
out({ type: 'stream_event', event: { delta: { text: 'are healthy.' } } });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'All pods are healthy.' }] } });
out({ type: 'result', result: 'All pods are healthy.', session_id: 'sess-1' });
`,
  { mode: 0o755 }
);

const coordinator = createCoordinator({
  sessionsFile: path.join(dir, 'web-sessions.json'),
  workspaceDir: dir,
  claudePath: fakeClaude,
  label: 'test',
});
const web = await startWeb(coordinator, { opaque: await registerSecret(SECRET), host: '127.0.0.1', port: 0 });
const base = `http://127.0.0.1:${web.port}/`;

function run(args, { secret = SECRET, stdin } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, NO_COLOR: '1' };
    delete env.HEIMDALL_URL;
    if (secret === null) delete env.HEIMDALL_SECRET;
    else env.HEIMDALL_SECRET = secret;
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end(stdin ?? '');
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

try {
  // A prompt runs once: the answer is on stdout, tool and status lines are on stderr.
  const ran = await run([base, '-p', 'check the pods']);
  assert.strictEqual(ran.code, 0, ran.stderr);
  assert.strictEqual(ran.stdout.trim(), 'All pods are healthy.', `stdout was: ${JSON.stringify(ran.stdout)}`);
  assert.ok(/▸ Bash/.test(ran.stderr) && /kubectl get pods/.test(ran.stderr), 'the tool call is shown');
  assert.ok(/done/.test(ran.stderr));
  console.log('✅ -p sends one prompt, streams the answer to stdout, and exits 0');

  // The same through a pipe.
  const piped = await run([base], { stdin: 'check the pods again\n' });
  assert.strictEqual(piped.code, 0, piped.stderr);
  assert.strictEqual(piped.stdout.trim(), 'All pods are healthy.');
  console.log('✅ A prompt on stdin runs once');

  // Server commands answer on the spot.
  const status = await run([base, '-p', '/status']);
  assert.strictEqual(status.code, 0, status.stderr);
  assert.ok(/Task: idle/.test(status.stdout) && /Session: /.test(status.stdout));
  console.log('✅ Server commands print their reply');

  // A wrong secret fails with the client-side message and nothing on stdout.
  const wrong = await run([base, '-p', 'hi'], { secret: 'not the right secret at all' });
  assert.strictEqual(wrong.code, 1);
  assert.strictEqual(wrong.stdout, '');
  assert.ok(/Wrong password/.test(wrong.stderr));
  console.log('✅ A wrong secret exits 1 without output');

  // No secret and no terminal: refuse rather than hang.
  const none = await run([base, '-p', 'hi'], { secret: null });
  assert.strictEqual(none.code, 1);
  assert.ok(/HEIMDALL_SECRET/.test(none.stderr));
  console.log('✅ No secret and no terminal is refused');

  // Ctrl+C only leaves. The task keeps running on the server and finishes without the client.
  {
    const env = { ...process.env, NO_COLOR: '1', HEIMDALL_SECRET: SECRET };
    delete env.HEIMDALL_URL;
    const child = spawn(process.execPath, [CLI, base, '-p', 'slow job'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end();
    let err = '';
    const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the task never started: ' + err)), 15000);
      child.stderr.on('data', (d) => {
        err += d;
        if (/▸ Bash/.test(err)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    child.kill('SIGINT');
    assert.strictEqual(await exited, 130);
    assert.ok(/keeps running on the server/.test(err), err);
    assert.ok(!/cancel(ed|ing)/i.test(err.replace(/\/cancel to stop it/, '')), 'Ctrl+C must not cancel: ' + err);
    // Still running after the client is gone...
    assert.strictEqual(coordinator.snapshot('web:operator').running, true, 'the task is still running');
    const during = await run([base, '-p', '/status']);
    assert.ok(/Task: running/.test(during.stdout), during.stdout);
    // ...and it finishes by itself, with its answer recorded.
    for (let i = 0; i < 100 && coordinator.snapshot('web:operator').running; i++) await new Promise((r) => setTimeout(r, 100));
    const after = coordinator.snapshot('web:operator');
    assert.strictEqual(after.running, false);
    assert.ok(after.messages.some((m) => m.role === 'assistant' && /All pods are healthy/.test(m.text)));
    assert.ok(!after.messages.some((m) => /canceled/i.test(m.text)));
    console.log('✅ Ctrl+C leaves, and the task keeps running and finishes on the server');
  }

  // Nothing listening: say so, and say what to do, instead of a bare "fetch failed".
  const down = await run(['http://127.0.0.1:9/', '-p', 'hi']);
  assert.strictEqual(down.code, 1);
  assert.ok(/Could not reach http:\/\/127\.0\.0\.1:9/.test(down.stderr) && /docker compose up/.test(down.stderr), down.stderr);
  assert.ok(!/fetch failed/.test(down.stderr));
  console.log('✅ An unreachable server gets a helpful message');

  // URLs follow the same rules as the browser client.
  const insecure = await run(['http://example.com/x/', '-p', 'hi']);
  assert.strictEqual(insecure.code, 1);
  assert.ok(/https/.test(insecure.stderr));
  console.log('✅ Plain http to another host is refused');

  // The conversation was recorded by the server like any other client's.
  const logged = coordinator.snapshot('web:operator').messages.filter((m) => m.role === 'assistant');
  assert.ok(logged.length >= 2);
} finally {
  coordinator.shutdown();
  await web.close();
}
console.log('CLI tests passed');
process.exit(0);
