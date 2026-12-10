import assert from "node:assert/strict";
import test from "node:test";
import * as nativeCrypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildPairUrl,
  createGeneratorSession,
  decodeQRPayload,
  encodeQRPayload,
  generateJoinQR,
  generateShareQR,
  handleScannedQR,
  parseQRFromUrl,
  runScannerHandshake,
} from "../dist/index.js";
import { MemoryAdapter } from "../dist/adapters/memory.js";

const credentials = {
  remotePath: "/protected-mesh",
  passphrase: "portable-mesh-key",
  connectionConfig: "recipient-secret",
};
const timing = { pollIntervalMs: 1, timeoutMs: 1000 };

for (const intent of ["share", "join"]) {
  test(
    `successful ${intent} pairing returns when best-effort relay deletion stalls`,
    { timeout: 500 },
    async () => {
      const adapter = new MemoryAdapter();
      adapter.deleteFile = () => new Promise(() => {});
      const common = { adapter, relayBase: "/relay", ...credentials, ...timing };
      const offer =
        intent === "share" ? await generateShareQR(common) : await generateJoinQR(common);
      const scanner = handleScannedQR({
        ...common,
        payload: offer.qrPayload,
        ownCredentials: credentials,
      });
      const [generated, scanned] = await Promise.all([
        intent === "share" ? offer.complete() : offer.credentials,
        scanner,
      ]);
      assert.deepEqual(intent === "share" ? scanned : generated, credentials);
    },
  );
}

for (const intent of ["share", "join"]) {
  test(`default ${intent} pairing uses ML-KEM-1024 and transfers existing credential fields`, async () => {
    const adapter = new MemoryAdapter();
    const captured = [];
    const write = adapter.writeFile.bind(adapter);
    adapter.writeFile = async (path, data) => {
      captured.push({
        path,
        data: typeof data === "string" ? data : new TextDecoder().decode(data),
      });
      return write(path, data);
    };
    const options = { adapter, relayBase: "/relay", ...credentials, ...timing };
    const invitation =
      intent === "share" ? await generateShareQR(options) : await generateJoinQR(options);
    assert.equal(invitation.qrPayload.suite, "ML-KEM-1024");
    const scanner = handleScannedQR({
      adapter,
      relayBase: "/relay",
      payload: invitation.qrPayload,
      ownCredentials: credentials,
      ...timing,
    });
    const [generated, scanned] = await Promise.all([
      intent === "share" ? invitation.complete() : invitation.credentials,
      scanner,
    ]);
    assert.deepEqual(intent === "share" ? scanned : generated, credentials);
    assert.equal(intent === "share" ? generated : scanned, intent === "share" ? undefined : null);
    const envelope = captured.find(({ path }) => path.endsWith("credentials.json"));
    assert.equal(JSON.parse(envelope.data).v, 3);
    assert.equal(envelope.data.includes(credentials.passphrase), false);
    assert.equal(JSON.stringify(adapter.dump()).includes(credentials.connectionConfig), false);
  });
}

test("ML-KEM invitations fit a compact QR and pair URL without including mesh credentials", async () => {
  const share = await generateShareQR({
    adapter: new MemoryAdapter(),
    relayBase: "/relay",
    ...credentials,
  });
  assert.ok(share.qrEncoded.length < 2953);
  assert.deepEqual(decodeQRPayload(encodeQRPayload(share.qrPayload)), share.qrPayload);
  const url = buildPairUrl("https://example.test/pair", share.qrPayload);
  assert.deepEqual(parseQRFromUrl(new URL(url).hash), share.qrPayload);
  assert.equal(share.qrEncoded.includes(credentials.connectionConfig), false);
  assert.throws(() => decodeQRPayload(`${share.qrEncoded}.extra`), /Invalid/);
});

test("malformed pq3 metadata throws the documented decode error", () => {
  const pub = "A".repeat(16);
  for (const metadata of [
    "!!",
    Buffer.from("{").toString("base64url"),
    Buffer.from("null").toString("base64url"),
    Buffer.from(JSON.stringify({ suite: "ML-KEM-1024", intent: "bogus" })).toString("base64url"),
  ]) {
    assert.throws(() => decodeQRPayload(`pq3.${metadata}.${pub}`), {
      message: "Invalid handshake QR payload",
    });
  }
});

test("classical invitations require scanner opt-in and remain usable with existing meshes", async () => {
  const adapter = new MemoryAdapter();
  const share = await generateShareQR({
    adapter,
    relayBase: "/relay",
    ...credentials,
    suite: "ECDH-P256",
    ...timing,
  });
  await assert.rejects(
    () => handleScannedQR({ adapter, relayBase: "/relay", payload: share.qrPayload, ...timing }),
    /explicit opt-in/,
  );
  assert.deepEqual(adapter.dump(), {});
  const [, received] = await Promise.all([
    share.complete(),
    handleScannedQR({
      adapter,
      relayBase: "/relay",
      payload: share.qrPayload,
      allowClassicalPairing: true,
      ...timing,
    }),
  ]);
  assert.deepEqual(received, credentials);
});

test("removing the suite cannot downgrade a post-quantum invitation", async () => {
  const adapter = new MemoryAdapter();
  const share = await generateShareQR({ adapter, relayBase: "/relay", ...credentials, ...timing });
  const { suite: _suite, ...stripped } = share.qrPayload;
  await assert.rejects(
    () => handleScannedQR({ adapter, relayBase: "/relay", payload: stripped, ...timing }),
    /explicit opt-in/,
  );
  await assert.rejects(
    () =>
      handleScannedQR({
        adapter,
        relayBase: "/relay",
        payload: { ...share.qrPayload, suite: "unknown" },
        ...timing,
      }),
    /Invalid/,
  );
  assert.deepEqual(adapter.dump(), {});
});

for (const field of ["adapterConfig", "capabilities", "expiresAt"]) {
  test(`v3 authenticates ${field} even without required capabilities`, async () => {
    const adapter = new MemoryAdapter();
    const share = await generateShareQR({
      adapter,
      relayBase: "/relay",
      ...credentials,
      ...timing,
    });
    const replacements = {
      adapterConfig: "changed",
      capabilities: { supported: ["injected"] },
      expiresAt: share.qrPayload.expiresAt + 1,
    };
    const [, scanned] = await Promise.allSettled([
      share.complete(),
      handleScannedQR({
        adapter,
        relayBase: "/relay",
        payload: { ...share.qrPayload, [field]: replacements[field] },
        ...timing,
      }),
    ]);
    assert.equal(scanned.status, "rejected");
  });
}

test("v3 refuses a credential envelope relabelled as classical", async () => {
  const adapter = new MemoryAdapter();
  const read = adapter.readFile.bind(adapter);
  adapter.readFile = async (path) => {
    const bytes = await read(path);
    if (!path.endsWith("credentials.json")) return bytes;
    const envelope = JSON.parse(new TextDecoder().decode(bytes));
    return new TextEncoder().encode(JSON.stringify({ ...envelope, v: 1 }));
  };
  const share = await generateShareQR({ adapter, relayBase: "/relay", ...credentials, ...timing });
  const [, scanned] = await Promise.allSettled([
    share.complete(),
    handleScannedQR({ adapter, relayBase: "/relay", payload: share.qrPayload, ...timing }),
  ]);
  assert.equal(scanned.status, "rejected");
  assert.match(scanned.reason.message, /Unexpected handshake envelope version/);
});

test("expired invitations and malformed public keys perform no relay writes", async () => {
  const adapter = new MemoryAdapter();
  const share = await generateShareQR({ adapter, relayBase: "/relay", ...credentials, ...timing });
  for (const payload of [
    { ...share.qrPayload, expiresAt: Date.now() - 61_000 },
    { ...share.qrPayload, generatorPub: "invalid" },
  ]) {
    await assert.rejects(() =>
      handleScannedQR({ adapter, relayBase: "/relay", payload, ...timing }),
    );
  }
  assert.deepEqual(adapter.dump(), {});
});

test("a generator is single-use, including concurrent attempts", async () => {
  const adapter = new MemoryAdapter();
  const session = await createGeneratorSession();
  const payload = {
    suite: session.suite,
    expiresAt: session.expiresAt,
    generatorPub: session.generatorPub,
    handshakeId: "one-use",
    intent: "share",
  };
  const first = session.complete(
    adapter,
    payload.handshakeId,
    "/relay",
    "share",
    credentials,
    timing,
  );
  await assert.rejects(
    () => session.complete(adapter, payload.handshakeId, "/relay", "share", credentials, timing),
    /consumed/,
  );
  const [, received] = await Promise.all([
    first,
    runScannerHandshake(adapter, payload, null, "/relay", timing),
  ]);
  assert.deepEqual(received, credentials);
});

test("invitation lifetime includes time spent waiting for the human", async () => {
  const session = await createGeneratorSession({ timeoutMs: 1 });
  await delay(5);
  const adapter = new MemoryAdapter();
  await assert.rejects(
    () => session.complete(adapter, "expired", "/relay", "share", credentials),
    /expired/,
  );
  assert.deepEqual(adapter.dump(), {});
});

test("a delayed scanner hello cannot initiate credential publication after expiry", async () => {
  const adapter = new MemoryAdapter();
  const session = await createGeneratorSession({ timeoutMs: 100 });
  const payload = {
    suite: session.suite,
    expiresAt: session.expiresAt,
    generatorPub: session.generatorPub,
    handshakeId: "slow-hello",
    intent: "join",
  };
  const write = adapter.writeFile.bind(adapter);
  const now = Date.now;
  adapter.writeFile = async (path, data) => {
    if (path.endsWith("scanner-pub.json")) {
      await delay(120);
      // Also exceed the scanner's clock-skew allowance.
      Date.now = () => now() + 61_000;
    }
    return write(path, data);
  };
  try {
    await assert.rejects(
      () => runScannerHandshake(adapter, payload, credentials, "/relay", timing),
      /expired/,
    );
  } finally {
    Date.now = now;
  }
  await delay(5);
  assert.deepEqual(adapter.dump(), {});
});

test("a scanner clock running ahead within the allowance still pairs", async () => {
  const adapter = new MemoryAdapter();
  const share = await generateShareQR({ adapter, relayBase: "/relay", ...credentials, ...timing });
  const now = Date.now;
  Date.now = () => now() + 30_000;
  let scanner;
  try {
    // The scanner checks expiry synchronously before its first await.
    scanner = runScannerHandshake(adapter, share.qrPayload, null, "/relay", timing);
  } finally {
    Date.now = now;
  }
  const [, received] = await Promise.all([share.complete(), scanner]);
  assert.deepEqual(received, credentials);
});

test("an authentic envelope read across the deadline is accepted", async () => {
  const adapter = new MemoryAdapter();
  const session = await createGeneratorSession({ timeoutMs: 150 });
  const payload = {
    suite: session.suite,
    expiresAt: session.expiresAt,
    generatorPub: session.generatorPub,
    handshakeId: "slow-read",
    intent: "join",
  };
  const read = adapter.readFile.bind(adapter);
  adapter.readFile = async (path) => {
    const bytes = await read(path);
    if (path.endsWith("credentials.json")) await delay(200);
    return bytes;
  };
  const [received] = await Promise.all([
    session.complete(adapter, payload.handshakeId, "/relay", "join", null, timing),
    runScannerHandshake(adapter, payload, credentials, "/relay", timing),
  ]);
  assert.deepEqual(received, credentials);
  await delay(5);
  assert.deepEqual(adapter.dump(), {});
});

test("a failed handshake removes its published relay files", async () => {
  const adapter = new MemoryAdapter();
  const session = await createGeneratorSession();
  const payload = {
    suite: session.suite,
    expiresAt: session.expiresAt,
    generatorPub: session.generatorPub,
    handshakeId: "abandoned",
    intent: "share",
  };
  await assert.rejects(
    () =>
      runScannerHandshake(adapter, payload, null, "/relay", { pollIntervalMs: 1, timeoutMs: 50 }),
    /timed out/,
  );
  await delay(5);
  assert.deepEqual(adapter.dump(), {});
});

test("unsupported required capabilities reject before sending a hello or credentials", async () => {
  const adapter = new MemoryAdapter();
  const share = await generateShareQR({
    adapter,
    relayBase: "/relay",
    ...credentials,
    capabilities: { supported: ["required-feature"], required: ["required-feature"] },
  });
  await assert.rejects(
    () => handleScannedQR({ adapter, relayBase: "/relay", payload: share.qrPayload, ...timing }),
    /capabilit/i,
  );
  assert.deepEqual(adapter.dump(), {});
});

test(
  "ML-KEM and transcript derivation interoperate with native Node crypto",
  { skip: typeof nativeCrypto.encapsulate !== "function" },
  async () => {
    const adapter = new MemoryAdapter();
    const share = await generateShareQR({
      adapter,
      relayBase: "/relay",
      ...credentials,
      ...timing,
    });
    const template = nativeCrypto
      .generateKeyPairSync("ml-kem-1024")
      .publicKey.export({ type: "spki", format: "der" });
    const publicKey = nativeCrypto.createPublicKey({
      key: Buffer.concat([
        template.subarray(0, -1568),
        Buffer.from(share.qrPayload.generatorPub, "base64url"),
      ]),
      type: "spki",
      format: "der",
    });
    const { ciphertext, sharedKey } = nativeCrypto.encapsulate(publicKey);
    const cipherText = ciphertext.toString("base64url");
    const transcript = Buffer.from(
      JSON.stringify({
        v: 3,
        suite: "ML-KEM-1024",
        expiresAt: share.qrPayload.expiresAt,
        intent: "share",
        handshakeId: share.qrPayload.handshakeId,
        generatorPub: share.qrPayload.generatorPub,
        adapterConfig: share.qrPayload.adapterConfig,
        cipherText,
        generatorCapabilities: { supported: [], required: [] },
        scannerCapabilities: { supported: [], required: [] },
      }),
    );
    const base = `/relay/handshake/${share.qrPayload.handshakeId}`;
    await adapter.writeFile(
      `${base}/scanner-pub.json`,
      JSON.stringify({ v: 3, suite: "ML-KEM-1024", cipherText }),
    );
    await share.complete();
    const envelope = JSON.parse(
      new TextDecoder().decode(await adapter.readFile(`${base}/credentials.json`)),
    );
    const key = nativeCrypto.hkdfSync(
      "sha384",
      sharedKey,
      nativeCrypto.createHash("sha384").update(transcript).digest(),
      "interocitor-handshake-v3/ML-KEM-1024",
      32,
    );
    const ciphertextWithTag = Buffer.from(envelope.ct, "base64url");
    const decipher = nativeCrypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64url"),
    );
    decipher.setAAD(transcript);
    decipher.setAuthTag(ciphertextWithTag.subarray(-16));
    const plaintext = Buffer.concat([
      decipher.update(ciphertextWithTag.subarray(0, -16)),
      decipher.final(),
    ]);
    assert.deepEqual(JSON.parse(plaintext.toString("utf8")), credentials);
    sharedKey.fill(0);
  },
);
