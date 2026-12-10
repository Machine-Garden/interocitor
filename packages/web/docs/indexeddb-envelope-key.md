# IndexedDB device envelope keys

`IndexedDbEnvelopeKeyProvider` persists a non-extractable AES-256-GCM key for
one browser credential namespace. Use it with `EnvelopedCredentialStore`, or
the `envelope` option of `createWebCredentialStore`, to protect a mesh
credential record across reloads. Each browser wraps its own copy of the
shared mesh credential under its own local key.

Import the class and `IndexedDbEnvelopeKeyOptions` from `@interocitor/web`
or `@interocitor/web/credential-store`.

## Constructor

`new IndexedDbEnvelopeKeyProvider(namespace, options?)` uses the stable
credential namespace that identifies one encryption domain. The optional
`databaseName` defaults to `interocitor-device-envelope-keys`. Empty names
throw `TypeError`. Construction performs no storage I/O.

The provider's `envelopeKeyId` is `indexeddb-device:v1`. Credential-envelope
v2 authenticates that identity and the namespace. The native key is used
directly for AES-GCM wrapping. Every saved credential envelope receives a fresh
random IV through the existing envelope store.

## Methods

| Method                       | Behavior                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provision()`                | Explicit enrollment action. Generates a non-extractable candidate and atomically stores it only when the namespace has no key. An existing valid key is reused. Resolves after the transaction commits. |
| `getKey(purpose?, request?)` | Loads an enrolled key for encryption or decryption. Both purposes reject missing state. A supplied envelope request must match the namespace and key identity.                                          |
| `clear()`                    | Deletes this namespace's key. Other namespaces keep their keys. Existing ciphertext requires recovery or pairing once its key is deleted.                                                               |

Call `provision()` when the application has established that this browser is
being enrolled. On ordinary startup, construct the provider and load
credentials directly. Calling enrollment unconditionally on startup could
replace a key lost through cleared storage and obscure the recovery decision.
`getKey` leaves that decision with the host.

Concurrent enrollment in two tabs uses one IndexedDB read/write transaction
per attempt. Both tabs use the record that wins creation. A corrupt record
rejects enrollment and reads instead of being overwritten. A retained instance
loads current state for every request, so clearing storage is visible on the
next operation.

## Storage and failures

The database has a `keys` object store indexed by the namespace. Each value is
`{ v: 1, key: CryptoKey }`, persisted through native structured cloning. The
stored key must be non-extractable AES-256-GCM with encryption and decryption
usages. The implementation never exports its raw bytes.

Missing or inaccessible key state raises `CredentialUnavailableError`.
Malformed records and mismatched envelope requests raise
`CredentialUnreadableError`. Credential loading propagates these failures and
preserves the envelope. Recover or pair the browser again, then provision a
replacement as part of that explicit enrollment flow. `provision()` keeps
rejecting an unreadable record instead of overwriting it, so call `clear()`
before provisioning a replacement for a malformed key. Enrollment writes use
strict IndexedDB durability. Secure randomness and
native CryptoKey persistence must be available in the browser.

The key belongs to the origin and browser profile. Clearing site storage can
destroy it. `extractable: false` restricts WebCrypto export, while authorized
origin code can still use the key to decrypt a credential envelope. Hardware
binding, operating-system storage protection and profile-copy resistance
depend on the browser and platform. This provider adds no user-verification
ceremony. See [the security model](../../core/docs/security-model.md) for the
endpoint and plaintext-row boundary.
