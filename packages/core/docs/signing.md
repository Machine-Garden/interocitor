# Signing (identity without identity)

Signing proves _who_ produced a record and that it was _not altered_ — without
accounts, login, or a central authority. A private key signs; the matching
public key verifies. Anyone can hold the public key and **check** a signature,
but only the private-key holder can **make** one.

That asymmetry is "identity without identity." In a shared chore list, a parent
signs the "allowance paid" record with their private key. Every device in the
mesh verifies it against the parent's published public key, yet a child cannot
forge a signed record — they do not hold the private key. Authority comes from a
key, not a server, so the mesh stays peer-to-peer and offline-first.

Signing is separate from the mesh key (symmetric AES-GCM, confidentiality) and
from the pairing channel (ML-KEM key establishment). Signed payloads are **not
secret** — they are _trustworthy_. Anyone holding the public key can read and
verify them.

- New key pairs use **ML-DSA-87**. The trusted verification key selects the
  algorithm. Tokens carry no algorithm negotiation.
- Select `{ algorithm: "ES256" }` when generating a classical key pair.
  Existing ES256 public/private exports and signed records remain supported.
- Import path: `@interocitor/core/crypto/signing` (also re-exported from the
  package root, `@interocitor/core`).

## Keys

```ts
import {
  generateSigningKeypair,
  exportPublicKey,
  importPublicKey,
  exportPrivateKey,
  importPrivateKey,
} from "@interocitor/core/crypto/signing";

const { privateKey, publicKey } = await generateSigningKeypair();

const pub = await exportPublicKey(publicKey);
const priv = await exportPrivateKey(privateKey);
```

`pub` can be distributed through a trusted channel. Keep `priv` secret in an
application-owned credential store. Both round-trip through the matching
`import*` function. The snippets on this page show partial application flows
with key custody and trust establishment supplied by the host.

ML-DSA exports use `ic-signing:v1:ML-DSA-87:public:<base64url>` or
`ic-signing:v1:ML-DSA-87:private:<base64url>`. Public material is 2,592 bytes,
private material is 4,896 bytes, and signatures are 4,627 bytes. These sizes
matter for request header limits, stored tokens and passkey blob capacity.
ES256 public exports are base64url SPKI and private exports are base64url
PKCS8. Unknown versioned key formats and wrong key kinds are rejected.

`generateSigningKeypair(options?)` returns `SigningKeyPair`. Its `SigningKey`
members are opaque ML-DSA handles or Web Crypto keys for ES256. ML-DSA handles
keep their byte material outside ordinary object serialization and support
explicit export. Unlike ES256 `CryptoKey` objects, ML-DSA handles cannot be
persisted in IndexedDB or sent through `postMessage`: structured clone yields an
unusable handle. Persist or transfer them through the exporter and importer.
The JavaScript implementation provides process-memory
custody, with no hardware-backed or non-extractability guarantee. Pass an
exported key through the matching importer when moving it across realms or
persisting it. Code running in the authorized endpoint can still sign or
export a private key it holds.

In browser apps, `@interocitor/web` can hold that exported private-key blob
behind a WebAuthn ceremony via `WebAuthnBlobStore` when signing should require
biometric or passkey confirmation.

## Raw bytes

```ts
import { sign, verify } from "@interocitor/core/crypto/signing";

const data = new TextEncoder().encode("chore-42:approved");
const signature = await sign(privateKey, data);
const ok = await verify(publicKey, data, signature); // boolean
```

`verify` returns `false` (never throws) on a bad signature or malformed input.
The signature bytes are ML-DSA-87 for an ML-DSA key and 64-byte P-1363
`r || s` for ES256. Verification uses the supplied trusted key's algorithm
and rejects cross-algorithm attempts. Choose trusted keys through application
policy before verifying a token.

## Tokens (JWT-shaped, on our terms)

A compact token is `base64url(claims).base64url(signature)`. The signed bytes
are exactly the encoded-claims segment — there is no JOSE header to tamper
with, and the algorithm is never read from the token.

```ts
import { signToken, verifyToken } from "@interocitor/core/crypto/signing";

// Parent signs an approval record. Claims are any JSON your app controls.
const token = await signToken(privateKey, { task: "chore-42", status: "approved" });

const record = await verifyToken(publicKey, token);
// → { iat, task: 'chore-42', status: 'approved' }  or  null
```

- `signToken` always adds `iat` (epoch seconds) and adds `exp` when
  `expiresInSeconds` is set (use it for grants that should expire). Override the
  clock with `issuedAt`.
- `verifyToken` returns the claims object, or `null` if the signature is
  invalid, the token is malformed, or it has expired. Expiry checking is on by
  default; disable with `{ checkExpiry: false }` or allow skew with
  `{ toleranceSeconds }`.

Claims must decode to a JSON object. An `exp` member must be a finite number
when present. Importing an existing ES256 public key preserves its algorithm
and verifies its existing tokens. A new ML-DSA key needs its own trusted
distribution and issuance policy. This API changes neither Worker grant
authentication nor mesh-content encryption.

## Where this fits

Use signing whenever some records must be **trusted to a specific author** even
though every device can write to the mesh: a parent approving a chore, a
moderator marking a post resolved, a device attesting "I produced this." The
verifier trusts the _key_, not a login.

Pick the right tool for the goal:

- **Trust who wrote public data** → sign it here. (Readable by all, forgeable by
  none.)
- **Hide data from some members** → seal it under an extra key
  ([Tainted files](tainted-files.md)).
- **Grant read access to encrypted data** → wrap a content key for a recipient
  through the pairing channel
  ([Shared key scenarios](shared-key-scenarios.md)).

Signing and sealing compose: a parent can sign a record _and_ seal an
attachment, so it is both forgery-proof and readable only by the intended
group.
