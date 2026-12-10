import assert from "node:assert/strict";
import test from "node:test";
import {
  Interocitor,
  MemoryLocalStore,
  PortablePassphraseKeySource,
  toFileRef,
} from "../dist/index.js";
import { MemoryAdapter } from "../dist/adapters/memory.js";
import { generateKey } from "../dist/crypto/keys.js";

async function endpoint(name, options = {}) {
  const adapter = options.adapter ?? new MemoryAdapter();
  const localStore = new MemoryLocalStore();
  const keySource = new PortablePassphraseKeySource(options.keySource);
  const db = new Interocitor(adapter, {
    dbName: name,
    remotePath: `/${name}`,
    localStore,
    keySource,
    autoCompact: false,
    batchWindowMs: 60000,
    flushDebounce: 60000,
    logLevel: "silent",
    ...options.config,
  });
  await db.connect();
  return { db, adapter, localStore, keySource };
}

async function pair(t, sourceOptions, destinationOptions) {
  const source = await endpoint("migration-source", sourceOptions);
  const destination = await endpoint("migration-destination", destinationOptions);
  t.after(async () => {
    await source.db.disconnect();
    await destination.db.disconnect();
  });
  return { source, destination };
}

test("fresh-key migration preserves IDs, pending live rows, nested file refs, seals and local connected stores", async (t) => {
  const { source, destination } = await pair(t);
  const sealKey = await generateKey({ extractable: false });
  const ordinaryBytes = new TextEncoder().encode("ordinary exact bytes");
  const sealedBytes = new TextEncoder().encode("restricted exact bytes");
  const ordinary = toFileRef(
    "documents/report.txt",
    await source.db.putFile("documents/report.txt", ordinaryBytes, "text/plain"),
  );
  const sealed = toFileRef(
    "cases/sealed.txt",
    await source.db.putFile("cases/sealed.txt", sealedBytes, "text/plain", {
      taint: "case",
      key: sealKey,
    }),
  );
  await source.db.putFile("unreferenced.txt", "keep this too", "text/plain");
  await source.db
    .table("tasks")
    .put("stable-id", { text: "pending edit", files: [ordinary, { nested: sealed }] });
  await source.db.table("tasks").put("removed", { text: "deleted" });
  await source.db.table("tasks").delete("removed");
  await source.db.connectedStores.put({
    id: "child",
    remotePath: "/child",
    passphrase: "child-key",
    encrypted: true,
    dbName: "child-cache",
  });
  assert.ok(await source.localStore.peekPendingBatch());

  const result = await source.db.copyToNewMesh(destination.db, {
    filePaths: ["unreferenced.txt"],
    resolveSealKey: () => sealKey,
  });
  assert.equal(result.rows, 1);
  assert.equal(result.files, 3);
  assert.notEqual(result.sourceMeshId, result.destinationMeshId);
  assert.notEqual(source.keySource.getPortableKey(), destination.keySource.getPortableKey());
  assert.deepEqual(
    await destination.db.table("tasks").row("stable-id"),
    await source.db.table("tasks").row("stable-id"),
  );
  assert.equal(await destination.db.table("tasks").row("removed"), undefined);
  assert.deepEqual(await destination.db.getFile(ordinary), ordinaryBytes);
  await assert.rejects(() => destination.db.getFile(sealed), /taint/);
  assert.deepEqual(await (await destination.db.openFile(sealed)).open(sealKey), sealedBytes);
  assert.equal(
    new TextDecoder().decode(await destination.db.getFile("unreferenced.txt")),
    "keep this too",
  );
  assert.equal((await destination.db.connectedStores.get("child")).passphrase, "child-key");
  assert.equal((await destination.localStore.getMeta("interocitor:mesh-copy:v1")).complete, true);
  assert.ok(await source.localStore.peekPendingBatch());
  const sourceNames = Object.keys(source.adapter.dump())
    .filter((path) => path.includes("/files/"))
    .map((path) => path.split("/").at(-1));
  const destinationNames = Object.keys(destination.adapter.dump())
    .filter((path) => path.includes("/files/"))
    .map((path) => path.split("/").at(-1));
  assert.equal(
    sourceNames.some((name) => destinationNames.includes(name)),
    false,
  );
  assert.deepEqual(
    await source.db.copyToNewMesh(destination.db, {
      filePaths: ["unreferenced.txt"],
      resolveSealKey: () => sealKey,
    }),
    result,
  );
});

test("an interrupted file copy resumes without replacing verified files or deleting source data", async (t) => {
  const { source, destination } = await pair(t);
  const a = toFileRef("a.txt", await source.db.putFile("a.txt", "first"));
  const b = toFileRef("b.txt", await source.db.putFile("b.txt", "second"));
  await source.db.table("notes").put("note", { a, b });
  const put = destination.adapter.putStoredFile.bind(destination.adapter);
  let attempts = 0;
  destination.adapter.putStoredFile = async (...args) => {
    if (++attempts === 2) throw new Error("interrupted upload");
    return put(...args);
  };
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /interrupted upload/);
  assert.equal((await destination.localStore.getMeta("interocitor:mesh-copy:v1")).complete, false);
  assert.equal(new TextDecoder().decode(await source.db.getFile(a)), "first");
  destination.adapter.putStoredFile = async (...args) => {
    attempts++;
    return put(...args);
  };
  const copied = await source.db.copyToNewMesh(destination.db);
  assert.equal(copied.files, 2);
  assert.equal(attempts, 3);
  assert.equal(new TextDecoder().decode(await destination.db.getFile(b)), "second");
});

test("changed source state cannot silently resume an earlier migration", async (t) => {
  const { source, destination } = await pair(t);
  const ref = toFileRef("document", await source.db.putFile("document", "original"));
  await source.db.table("notes").put("n", { ref });
  const put = destination.adapter.putStoredFile.bind(destination.adapter);
  destination.adapter.putStoredFile = async () => {
    throw new Error("upload failed");
  };
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /upload failed/);
  destination.adapter.putStoredFile = put;
  await source.db.table("notes").patch("n", { changed: true });
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /source changed/);
  assert.equal(await destination.db.table("notes").row("n"), undefined);
});

test("reused keys and unrelated destinations are rejected before migration writes", async (t) => {
  const source = await endpoint("same-key-source");
  const destination = await endpoint("same-key-target", {
    keySource: { portableKey: source.keySource.getPortableKey() },
  });
  t.after(async () => {
    await source.db.disconnect();
    await destination.db.disconnect();
  });
  await source.db.table("notes").put("n", { text: "source" });
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /different mesh key/);
  assert.equal(await destination.localStore.getMeta("interocitor:mesh-copy:v1"), undefined);

  const isolated = await endpoint("unrelated-target");
  t.after(() => isolated.db.disconnect());
  await isolated.db.table("notes").put("keep", { text: "unrelated" });
  await assert.rejects(() => source.db.copyToNewMesh(isolated.db), /already contains rows/);
  assert.equal((await isolated.db.table("notes").row("keep")).text, "unrelated");
});

test("missing seal keys reject before destination rows, files or checkpoints are created", async (t) => {
  const { source, destination } = await pair(t);
  const key = await generateKey();
  const ref = toFileRef(
    "sealed",
    await source.db.putFile("sealed", "secret", undefined, { taint: "restricted", key }),
  );
  await source.db.table("notes").put("n", { ref });
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /seal key is required/);
  assert.equal(await destination.localStore.getMeta("interocitor:mesh-copy:v1"), undefined);
  assert.equal(
    Object.keys(destination.adapter.dump()).some((path) => path.includes("/files/")),
    false,
  );
});

test("row publication must survive a cold remote read and can be retried after a lost write", async (t) => {
  const { source, destination } = await pair(t);
  await source.db.table("notes").put("n", { text: "must reach remote" });
  const write = destination.adapter.writeFile.bind(destination.adapter);
  destination.adapter.writeFile = async (path, data) => {
    if (path.includes("/changes/") && !path.endsWith("/head.json")) return;
    return write(path, data);
  };
  await assert.rejects(() => source.db.copyToNewMesh(destination.db));
  assert.equal((await destination.localStore.getMeta("interocitor:mesh-copy:v1")).complete, false);
  destination.adapter.writeFile = write;
  const result = await source.db.copyToNewMesh(destination.db);
  assert.equal(result.rows, 1);
  assert.equal((await destination.localStore.getMeta("interocitor:mesh-copy:v1")).complete, true);
});

test("an edit made while files are copying prevents a successful stale cutover", async (t) => {
  const { source, destination } = await pair(t);
  const ref = toFileRef("document", await source.db.putFile("document", "original"));
  await source.db.table("notes").put("n", { ref, text: "before" });
  const put = destination.adapter.putStoredFile.bind(destination.adapter);
  destination.adapter.putStoredFile = async (...args) => {
    await source.db.table("notes").patch("n", { text: "edited during copy" });
    return put(...args);
  };
  await assert.rejects(
    () => source.db.copyToNewMesh(destination.db),
    /Source changed during migration/,
  );
  assert.equal((await source.db.table("notes").row("n")).text, "edited during copy");
  assert.equal((await destination.localStore.getMeta("interocitor:mesh-copy:v1")).complete, false);
});

test("unexpected destination rows are preserved and reject a partial-copy retry", async (t) => {
  const { source, destination } = await pair(t);
  const ref = toFileRef("document", await source.db.putFile("document", "original"));
  await source.db.table("notes").put("n", { ref });
  const put = destination.adapter.putStoredFile.bind(destination.adapter);
  destination.adapter.putStoredFile = async () => {
    throw new Error("interrupted");
  };
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /interrupted/);
  destination.adapter.putStoredFile = put;
  await destination.db.table("notes").put("unrelated", { text: "keep" });
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /Destination rows changed/);
  assert.equal((await destination.db.table("notes").row("unrelated")).text, "keep");
});

test("simultaneous copy calls serialize and preserve the same result", async (t) => {
  const { source, destination } = await pair(t);
  await source.db.table("notes").put("n", { text: "copy once" });
  const [first, second] = await Promise.all([
    source.db.copyToNewMesh(destination.db),
    source.db.copyToNewMesh(destination.db),
  ]);
  assert.deepEqual(first, second);
  assert.equal((await destination.db.table("notes").query()).length, 1);
});

test("live rows without published columns are skipped like ordinary replication", async (t) => {
  const { source, destination } = await pair(t);
  await source.db.table("notes").put("empty", {});
  await source.db.table("notes").put("n", { text: "copied" });
  const result = await source.db.copyToNewMesh(destination.db);
  assert.equal(result.rows, 1);
  assert.equal(await destination.db.table("notes").row("empty"), undefined);
  assert.equal((await destination.db.table("notes").row("n")).text, "copied");
});

test("existing destination connected stores are preserved and reject the copy", async (t) => {
  const { source, destination } = await pair(t);
  await source.db.table("notes").put("n", { text: "source" });
  const child = { id: "child", remotePath: "/child", encrypted: true, dbName: "child-cache" };
  await source.db.connectedStores.put({ ...child, passphrase: "source-child" });
  await destination.db.connectedStores.put({ ...child, passphrase: "destination-child" });
  await assert.rejects(
    () => source.db.copyToNewMesh(destination.db),
    /already contains connected stores/,
  );
  assert.equal(await destination.localStore.getMeta("interocitor:mesh-copy:v1"), undefined);
  assert.equal((await destination.db.connectedStores.get("child")).passphrase, "destination-child");
});

test("conflicting destination connected stores reject a partial-copy retry without overwriting", async (t) => {
  const { source, destination } = await pair(t);
  const ref = toFileRef("document", await source.db.putFile("document", "original"));
  await source.db.table("notes").put("n", { ref });
  const child = { id: "child", remotePath: "/child", encrypted: true, dbName: "child-cache" };
  await source.db.connectedStores.put({ ...child, passphrase: "source-child" });
  const put = destination.adapter.putStoredFile.bind(destination.adapter);
  destination.adapter.putStoredFile = async () => {
    throw new Error("interrupted");
  };
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /interrupted/);
  destination.adapter.putStoredFile = put;
  await destination.db.connectedStores.put({ ...child, passphrase: "destination-child" });
  await assert.rejects(
    () => source.db.copyToNewMesh(destination.db),
    /Destination connected store changed/,
  );
  assert.equal((await destination.db.connectedStores.get("child")).passphrase, "destination-child");
  await destination.db.connectedStores.put({ ...child, passphrase: "source-child" });
  assert.equal((await source.db.copyToNewMesh(destination.db)).rows, 1);
});

test("a reused destination file must keep the source content type", async (t) => {
  const { source, destination } = await pair(t);
  const ref = toFileRef("document", await source.db.putFile("document", "same", "text/plain"));
  await source.db.table("notes").put("n", { ref });
  const write = destination.adapter.writeFile.bind(destination.adapter);
  destination.adapter.writeFile = async (path, data) => {
    if (path.includes("/changes/")) throw new Error("interrupted publish");
    return write(path, data);
  };
  await assert.rejects(() => source.db.copyToNewMesh(destination.db), /interrupted publish/);
  destination.adapter.writeFile = write;
  await destination.db.putFile("document", "same", "application/octet-stream");
  await assert.rejects(
    () => source.db.copyToNewMesh(destination.db),
    /Destination file changed during migration/,
  );
});
