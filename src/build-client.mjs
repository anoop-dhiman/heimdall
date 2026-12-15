// Builds the local client: one HTML file with the page, the markdown renderer, the OPAQUE
// library, and the sealed-channel code inlined. Keep the file on your own machine and open it
// from disk. It is never served by Heimdall, so the code that handles your secret cannot be
// swapped by anything between you and the server.
//
//   node src/build-client.mjs <server-url> [--out file] [--allow-insecure-http]
//
// The file holds no secret. You type your secret into the page at sign-in.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => fs.readFileSync(path.join(srcDir, name), 'utf8');

// The vendored OPAQUE library is the code that handles the secret. The build refuses to inline
// anything but the exact file that was reviewed (see src/vendor/OPAQUE-SOURCE.txt).
export const VENDORED_OPAQUE_SHA256 = '1e8d56383a77948e453085b6d4f52dcb9645f8bfff32395738b63d3a2e2fcb52';

const HOSTNAME = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])$/;

const escapeAttribute = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function normalizeServerUrl(value, { allowInsecureHttp = false } = {}) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error(`Not a URL: ${value}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (allowInsecureHttp || local))) {
    throw new Error('The server URL must start with https://');
  }
  if (!HOSTNAME.test(url.hostname)) throw new Error('The server URL has an unusual host name.');
  if (url.search || url.hash || url.username || url.password) {
    throw new Error('The server URL must not contain a query, fragment, or credentials.');
  }
  return url.origin + url.pathname.replace(/\/*$/, '/');
}

// Wraps an ES module's source in a function so its names stay private, and returns the
// code that binds its exports in the page's module scope. Imports are only allowed from
// modules that are inlined before this one (`provided`), and are turned into the bindings
// that earlier inlining created.
function inlineModule(source, { provided = {}, namespace = null } = {}) {
  const names = [...source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)].map(
    (match) => match[1]
  );
  // The vendored OPAQUE module ends with: export { a, b, c };
  const listed = source.match(/^export\s*\{([^}]*)\};?\s*$/m);
  if (listed) names.push(...listed[1].split(',').map((n) => n.trim()).filter(Boolean));

  let body = source;
  for (const match of source.matchAll(/^import\s[^;]*?from\s+['"]([^'"]+)['"];?[ \t]*$/gm)) {
    if (!(match[1] in provided)) throw new Error(`Inlined module imports ${match[1]}, which is not inlined before it.`);
    body = body.replace(match[0], () => '');
  }
  if (/^import[\s({*]/m.test(body)) throw new Error('Inlined modules cannot have other imports.');
  body = body.replace(/^export\s*\{[^}]*\};?\s*$/m, '').replace(/^export\s+/gm, '');
  const list = names.join(', ');
  if (namespace) return `const ${namespace} = (() => {\n${body}\nreturn { ${list} };\n})();\n`;
  return `const { ${list} } = (() => {\n${body}\nreturn { ${list} };\n})();\n`;
}

// JSON that is safe inside an inline <script>.
const scriptJson = (value) =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function buildClient({ serverUrl, allowInsecureHttp = false }) {
  const baseUrl = normalizeServerUrl(serverUrl, { allowInsecureHttp });

  const importLine = "import { parseMarkdown, safeHref } from './markdown.mjs';\n";
  const marker = '/* @local-client */\n';
  let page = read('web-ui.html');
  if (!page.includes(importLine) || !page.includes(marker)) throw new Error('web-ui.html is missing the build markers.');

  const config = `const HEIMDALL_LOCAL = ${scriptJson({ baseUrl })};\n`;
  // Order matters: each module may only import what is inlined above it. The OPAQUE library
  // is bound as `opaque`, which is the name `import * as opaque` gives it in channel-client.
  const opaqueSource = read('vendor/opaque.mjs');
  if (createHash('sha256').update(opaqueSource).digest('hex') !== VENDORED_OPAQUE_SHA256) {
    throw new Error('src/vendor/opaque.mjs is not the reviewed file. Refusing to build.');
  }
  const inlined =
    inlineModule(read('markdown.mjs')) +
    inlineModule(opaqueSource, { namespace: 'opaque' }) +
    inlineModule(read('opaque-params.mjs')) +
    inlineModule(read('channel-client.mjs'), { provided: { './vendor/opaque.mjs': true, './opaque-params.mjs': true } }) +
    config;
  // Function replacers keep "$" in the inlined code from being read as replacement patterns.
  page = page.replace(importLine, () => '').replace(marker, () => inlined);

  // Every inline script is allowed by its hash, and nothing else can run.
  const scriptHashes = [];
  for (const match of page.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    if (/\ssrc\s*=/.test(match[1] || '')) throw new Error('The client may not load external scripts.');
    scriptHashes.push(createHash('sha256').update(match[2]).digest('base64'));
  }
  if (scriptHashes.length === 0) throw new Error('Expected inline scripts.');

  const origin = new URL(baseUrl).origin;
  const csp = [
    "default-src 'none'",
    // 'wasm-unsafe-eval' lets the OPAQUE library compile its WebAssembly; it does not allow eval().
    `script-src ${scriptHashes.map((hash) => `'sha256-${hash}'`).join(' ')} 'wasm-unsafe-eval'`,
    "style-src 'unsafe-inline'",
    `connect-src ${origin}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">\n`;
  const note = `<!-- Heimdall local client for ${baseUrl}. Holds no secret: you type it at sign-in. -->\n`;
  const charset = '<meta charset="utf-8">';
  if (!page.includes(charset)) throw new Error('web-ui.html has no charset declaration.');
  page = page.replace(charset, () => `${charset}\n  ${note}  ${meta}`);
  return { html: page, baseUrl, scriptHashes };
}

function main(argv) {
  const args = argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--') && !['--out'].includes(a)));
  const outIndex = args.indexOf('--out');
  const out = outIndex !== -1 ? args[outIndex + 1] : 'heimdall-client.html';
  const outValueIndex = outIndex === -1 ? -1 : outIndex + 1;
  const positional = args.filter((a, i) => !a.startsWith('--') && i !== outValueIndex);
  if (positional.length !== 1) {
    console.error('Usage: ./build-client.sh <server-url> [--out file] [--allow-insecure-http]');
    console.error('Example: ./build-client.sh https://example.com/heimdall/web/');
    process.exit(1);
  }

  const { html, baseUrl, scriptHashes } = buildClient({
    serverUrl: positional[0],
    allowInsecureHttp: flags.has('--allow-insecure-http'),
  });
  fs.writeFileSync(out, html);
  const fileHash = createHash('sha256').update(html).digest('hex');
  console.log(`[+] Wrote ${out}`);
  console.log(`    Server:      ${baseUrl}`);
  console.log('    Secret:      none in the file; you type it at sign-in');
  console.log(`    SHA-256:     ${fileHash}`);
  console.log('    Open it from disk in your browser. Check the SHA-256 later with: shasum -a 256 ' + out);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv);
  } catch (err) {
    console.error(`[-] ${err.message}`);
    process.exit(1);
  }
}
