// Values both ends of the sealed channel must agree on. This file is also inlined into the
// local client by src/build-client.mjs, so it holds plain constants only.

// The single operator account the server stores a registration record for.
export const OPAQUE_USER = 'heimdall-operator';

// Names bound into every OPAQUE login, so a login for one deployment role cannot be
// replayed as another.
export const OPAQUE_IDENTIFIERS = { client: 'heimdall-operator', server: 'heimdall' };

// Argon2id settings used on the client before the secret enters the protocol: 64 MiB, 3
// passes. The larger RFC profile needs 2 GiB, which browsers cannot allocate.
export const OPAQUE_STRETCHING = 'memory-constrained';
