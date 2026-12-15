// Reads the secret from stdin (first line) and prints the two .env lines.
// Run through ./set-secret.sh, which prompts without echo.
import { registerSecret } from './opaque-register.mjs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const secret = Buffer.concat(chunks).toString('utf8').replace(/\r?\n[\s\S]*$/, '');

try {
  const existing = (process.env.WEB_OPAQUE_SETUP || '').trim();
  const { setup, record } = await registerSecret(secret, existing);
  if (!existing) console.log(`WEB_OPAQUE_SETUP=${setup}`);
  console.log(`WEB_OPAQUE_RECORD=${record}`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
