import assert from 'node:assert';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { buildClient, normalizeServerUrl, VENDORED_OPAQUE_SHA256 } from '../src/build-client.mjs';

// Server URLs: https only (plain http only for this machine or when asked), no extras.
assert.strictEqual(normalizeServerUrl('https://example.com/heimdall/web'), 'https://example.com/heimdall/web/');
assert.strictEqual(normalizeServerUrl('https://example.com/heimdall/web//'), 'https://example.com/heimdall/web/');
assert.strictEqual(normalizeServerUrl('https://example.com'), 'https://example.com/');
assert.strictEqual(normalizeServerUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/');
assert.throws(() => normalizeServerUrl('http://example.com/x'), /https/);
assert.strictEqual(normalizeServerUrl('http://example.com/x', { allowInsecureHttp: true }), 'http://example.com/x/');
for (const bad of ['ftp://example.com/', 'https://example.com/a?x=1', 'https://example.com/a#f', 'https://u:p@example.com/', 'not a url']) {
  assert.throws(() => normalizeServerUrl(bad), undefined, `should reject ${bad}`);
}

// A built client is self-contained.
const { html, baseUrl } = buildClient({ serverUrl: 'https://example.com/heimdall/web' });
assert.strictEqual(baseUrl, 'https://example.com/heimdall/web/');
assert.ok(!/^\s*import\s.*from/m.test(html), 'no module imports remain');
assert.ok(!/\ssrc\s*=/.test(html), 'no external resources');
const vendored = fs.readFileSync(new URL('../src/vendor/opaque.mjs', import.meta.url), 'utf8');
const hostsInVendor = new Set([...vendored.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]));
const hostsInPage = [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/https?:\/\/[^\s'"`)<]+/g)].map((m) => m[0]);
for (const host of hostsInPage) {
  assert.ok(/^https:\/\/example\.com/.test(host) || hostsInVendor.has(host), `unexpected URL in the page: ${host}`);
}
assert.ok(html.includes('createLocalTransport') && html.includes('parseMarkdown'), 'channel and markdown code are inlined');
assert.ok(html.includes('startLogin') && html.includes('finishLogin'), 'the OPAQUE client code is inlined');
assert.ok(html.includes('const opaque = (() => {'), 'the vendored library is bound as opaque');
assert.ok(!/^\s*export\s/m.test(html), 'no export statements remain');
assert.ok(!html.includes('linkKey') && !html.includes('link key'), 'no link key is involved any more');
assert.ok(html.includes('"baseUrl":"https://example.com/heimdall/web/"'));

// The policy allows exactly the inline scripts that are present, and only the one server.
const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
assert.match(csp, /default-src 'none'/);
assert.match(csp, /connect-src https:\/\/example\.com;/);
assert.match(csp.match(/script-src[^;]*/)[0], /'wasm-unsafe-eval'/, 'WebAssembly may compile, nothing else may eval');
assert.ok(!/'unsafe-eval'/.test(csp));
assert.ok(!/unsafe-inline/.test(csp.match(/script-src[^;]*/)[0]), 'scripts are allowed by hash only');
const blocks = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
assert.ok(blocks.length >= 2);
for (const block of blocks) {
  const hash = createHash('sha256').update(block).digest('base64');
  assert.ok(csp.includes(`'sha256-${hash}'`), 'every inline script is covered by a hash');
}
const charsetAt = html.indexOf('<meta charset');
assert.ok(charsetAt !== -1 && charsetAt < html.indexOf('Content-Security-Policy'), 'charset comes before the policy');

// A hostile server URL cannot break out of the script.
const odd = buildClient({ serverUrl: 'https://example.com/a</script><script>alert(1)/' });
assert.ok(!odd.html.includes('</script><script>alert(1)'), 'URL text cannot close the script');

// The built file holds no secret and no state: it is the same for everyone with the same URL.
assert.ok(!/WEB_OPAQUE|registrationRecord|serverSetup\s*[:=]\s*['"]/.test(html), 'no registration data is embedded');

// The same source builds the same file. builds the same file.
assert.strictEqual(buildClient({ serverUrl: 'https://example.com/x/' }).html, buildClient({ serverUrl: 'https://example.com/x/' }).html);

// The page must work under any path prefix, so it may not use root-absolute URLs.
const template = fs.readFileSync(new URL('../src/web-ui.html', import.meta.url), 'utf8');
assert.ok(!/(?:fetch|api)\(\s*['"`]\//.test(template), 'no root-absolute fetch/api URLs');
assert.ok(!/(?:action|src|href)=["']\//.test(template), 'no root-absolute action/src/href');
assert.ok(!/from\s+['"]\//.test(template), 'no root-absolute module imports');
assert.ok(!/EventSource|document\.cookie/.test(template), 'the page has no plain-mode transport');

// The command line works with and without --out (the default file name lands in the working directory).
{
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cli-'));
  const script = new URL('../src/build-client.mjs', import.meta.url).pathname;
  const plain = spawnSync('node', [script, 'http://127.0.0.1:8787/'], { cwd: work, encoding: 'utf8' });
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.ok(fs.existsSync(path.join(work, 'heimdall-client.html')), 'default output file is written');
  const named = spawnSync('node', [script, 'http://127.0.0.1:8787/', '--out', 'named.html'], { cwd: work, encoding: 'utf8' });
  assert.strictEqual(named.status, 0, named.stderr);
  assert.ok(fs.existsSync(path.join(work, 'named.html')));
  const none = spawnSync('node', [script], { cwd: work, encoding: 'utf8' });
  assert.notStrictEqual(none.status, 0, 'a missing URL is refused');
  fs.rmSync(work, { recursive: true, force: true });
}

// Host names with characters that could escape the policy or the page are refused.
for (const bad of ['https://a"b.example/', 'https://a;b.example/', "https://a'b.example/", 'https://a,b.example/', 'https://a|b.example/']) {
  assert.throws(() => normalizeServerUrl(bad), /unusual host name|Not a URL/, bad);
}
assert.strictEqual(normalizeServerUrl('https://sub-domain.example.com:8443/x'), 'https://sub-domain.example.com:8443/x/');

// The OPAQUE library that goes into the page is the reviewed file, and the build says so if it changes.
assert.strictEqual(
  createHash('sha256').update(fs.readFileSync(new URL('../src/vendor/opaque.mjs', import.meta.url))).digest('hex'),
  VENDORED_OPAQUE_SHA256
);
assert.ok(fs.readFileSync(new URL('../src/vendor/OPAQUE-SOURCE.txt', import.meta.url), 'utf8').includes(VENDORED_OPAQUE_SHA256));

console.log('✅ Local client build tests passed');
