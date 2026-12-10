# Move a mesh to a fresh key

Use `source.copyToNewMesh(destination, options?)` when a mesh key may have been
exposed, or when retiring a key distributed through classical pairing. The
method copies current live row values and IDs into a different encrypted mesh,
rewrites durable files under its key, and verifies the result before returning.
The source remains available for rollback and reconciliation.

## Prepare the endpoints

Reconcile outstanding edits from the devices being retained, then pause their
application writers. An offline device may hold edits that the copying endpoint
has never received. Decide how those edits will be collected before retiring
the old mesh. Keep the destination private to the migration endpoint until
cutover and use a durable local store for its retry checkpoint.

Create the destination with a new remote namespace, a separate local store and
credential namespace, a newly generated AES-256 key, and the same application
schema as the source. Connect both endpoints. The operation rejects equal mesh
identities, shared local-store instances, reused keys, mismatched schema
versions, an unencrypted endpoint, and unrelated destination rows or
connected-store entries. A local
wrapping-key change alone leaves the mesh content key in place.

## Copy and verify

This partial application flow assumes an existing connected `source`, an
authenticated `destinationAdapter`, matching `schema`, and a fresh destination
local store and credential store. The host supplies any file-seal key lookup.

```ts
import { Interocitor, PortablePassphraseKeySource } from "@interocitor/core";

const destinationKeys = new PortablePassphraseKeySource({
  credentialStore: destinationCredentials,
});
const destination = new Interocitor(destinationAdapter, {
  dbName: "my-app-fresh-key",
  remotePath: "/my-app-fresh-key",
  localStore: destinationLocalStore,
  keySource: destinationKeys,
  schema,
});
await destination.connect();

const result = await source.copyToNewMesh(destination, {
  filePaths: additionalDurablePaths,
  resolveSealKey: lookupExistingSealKey,
});
```

The method discovers same-mesh `FileRef` objects inside live row values,
including nested objects and arrays. Supply paths for additional durable files
through `filePaths`. Hidden remote object names cannot reveal those application
paths, so keep an application inventory of files outside the row graph.

Discovery is shape-based. Any nested object with a string `path`, a 64-digit
lowercase hex `digest` and a non-negative integer `size` is treated as a file
reference, whether or not the application meant it as one. Each discovered
path must exist in the source with that digest and size, otherwise the copy
rejects with `Source file changed or is missing` before destination writes.
Stale references, such as a row still pointing at an earlier version of an
overwritten path, and application values with the same shape fail the same way.
Repair or remove those values in the source, or rename their fields, before
copying.

`resolveSealKey(taint, path)` returns the existing extra key for a sealed file.
Seals and their labels are preserved. Missing keys reject the operation. File
copying uses the direct remote file APIs and requires network availability.

The snapshot includes live rows from the copying replica, including its queued
local edits. Deleted rows remain in the source history. Rows with no columns,
such as `put(id, {})`, publish nothing to the source mesh and are skipped. The
destination receives new CRDT writes with the same row IDs and payload values,
authored by the destination device; source row owners and clocks are not
carried over. Connected-store entries are copied into its local credential
registry. The operation leaves application schema transformations to the
application.

Each row is promoted and flushed as its own remote change object. A mesh with N
live rows costs N change writes during the copy and N change objects in the
verifying cold replay, so allow for that on slower adapters such as WebDAV or
Google Drive. Destination [compaction](compaction.md) later folds these objects
into a snapshot.

Files are opened against their source digest, uploaded to their new hidden
names, then read back and checked. Rows are flushed and checked through a cold
read-only remote replay. Completion rejects if queued migration rows remain,
remote readback fails, or the source changes during the operation. These checks
observe individual reads and writes across the two meshes. The host owns the
pause and cutover coordination.

## Resume an interrupted copy

Retry the same call with the same source state, file inventory, destination
local store and seal keys. A destination-local checkpoint binds the operation
to the source snapshot and both mesh identities. Already copied files are
read back before being reused when their digest, seal label and content type
match. Matching local rows can be republished while the copy is incomplete.
Connected-store entries already in the destination must equal the source entry
apart from registry timestamps. Conflicting destination data is preserved and
rejects the retry.

If the source changed after an interruption, reconcile it and choose a fresh
destination for the new snapshot. Retain the source and partial destination
until the intended data is accounted for. A cleared checkpoint with partial
data also requires a fresh destination.

The result contains `sourceMeshId`, `destinationMeshId`, `rows` and `files`.
The latter two count copied live rows and selected durable files.

## Cut over the application

Create a new recovery wrapper using a freshly generated recovery phrase, then
enroll retained devices through the new mesh's default post-quantum pairing.
Use separate local stores and credential namespaces on those devices. Update
application routes and connected-store pointers to select the destination.
Retire access to the old namespace according to the host's storage policy and
stop old endpoints from continuing the old workflow. Disconnecting an engine
attempts to flush its queued work, so coordinate that step with the retirement
policy. See [Recovery phrases](recovery.md) and [Pair devices](pairing.md).

Keep trusted ES256 public keys when historical application signatures need
verification, and distribute new ML-DSA signing keys through the application's
trust policy. A connected child mesh retains its own key and lifecycle.

Fresh-key copying protects the new copy and future writes distributed through
the stronger enrollment path. Captured ciphertext retains the security of its
original key and distribution channel. Existing recovery wrappers still restore
their original mesh. The operation changes neither the stored row/file
envelope formats nor the compaction epoch's meaning.
