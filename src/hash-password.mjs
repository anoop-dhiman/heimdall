import { readFileSync } from 'node:fs';
import { hashPassword } from './auth.mjs';

let password = readFileSync(0, 'utf8');
if (password.endsWith('\n')) password = password.slice(0, -1);
if (password.endsWith('\r')) password = password.slice(0, -1);

if (!password) {
  console.error('Password cannot be empty.');
  process.exit(1);
}

const hash = await hashPassword(password);
process.stdout.write(`${hash}\n`);
