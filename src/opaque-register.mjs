// Creates the two values the server keeps for sign-in: WEB_OPAQUE_SETUP (the server's own
// OPAQUE keys) and WEB_OPAQUE_RECORD (the registration of your secret). The server never gets
// the secret or a hash of it; the record is what OPAQUE computes from it, and testing a guess
// against the record alone is not possible without also holding the setup.
import * as opaque from './vendor/opaque.mjs';
import { OPAQUE_IDENTIFIERS, OPAQUE_STRETCHING, OPAQUE_USER } from './opaque-params.mjs';

export const MIN_SECRET_LENGTH = 12;

// Pass an existing setup to keep it (so only the record changes when you rotate the secret).
export async function registerSecret(secret, existingSetup = '') {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`The secret must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  await opaque.ready;
  const setup = existingSetup || opaque.server.createSetup();
  const start = opaque.client.startRegistration({ password: secret });
  const { registrationResponse } = opaque.server.createRegistrationResponse({
    serverSetup: setup,
    userIdentifier: OPAQUE_USER,
    registrationRequest: start.registrationRequest,
  });
  const finish = opaque.client.finishRegistration({
    clientRegistrationState: start.clientRegistrationState,
    registrationResponse,
    password: secret,
    identifiers: OPAQUE_IDENTIFIERS,
    keyStretching: OPAQUE_STRETCHING,
  });
  return { setup, record: finish.registrationRecord };
}
