import assert from 'node:assert';
import { agentEnv } from '../src/runtime.mjs';

const env = agentEnv({
  PATH: '/usr/bin',
  HOME: '/home/node',
  ANTHROPIC_BASE_URL: 'http://bifrost:8080',
  WEB_OPAQUE_SETUP: 'secret-setup',
  WEB_OPAQUE_RECORD: 'secret-record',
  GIT_PAT: 'ghp_x',
  DOCKER_PASSWORD: 'pw',
  KUBECONFIG_BASE64: 'abc',
  GOOGLE_API_KEY: 'key',
  BIFROST_ENCRYPTION_KEY: 'k',
});
assert.deepStrictEqual(Object.keys(env).sort(), ['ANTHROPIC_BASE_URL', 'CI', 'FORCE_COLOR', 'HOME', 'PATH']);
assert.strictEqual(env.CI, 'true');
console.log('✅ The agent process does not inherit secrets');
