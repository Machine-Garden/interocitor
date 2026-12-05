import assert from "node:assert/strict";
import test from "node:test";
import * as nativeCrypto from "node:crypto";
import {
  generateSigningKeypair,
  exportPublicKey,
  importPublicKey,
  exportPrivateKey,
  importPrivateKey,
  sign,
  verify,
  signToken,
  verifyToken,
} from "../dist/crypto/signing.js";

const message = new TextEncoder().encode("authorize this operation");

test("ML-DSA-87 is the default and private material requires explicit export", async () => {
  const keys = await generateSigningKeypair();
  assert.equal(keys.publicKey.algorithm, "ML-DSA-87");
  assert.equal(keys.privateKey.algorithm, "ML-DSA-87");
  assert.equal(Object.keys(keys.privateKey).length, 2);
  assert.equal(Object.isFrozen(keys.privateKey), true);
  const publicExport = await exportPublicKey(keys.publicKey);
  const privateExport = await exportPrivateKey(keys.privateKey);
  assert.match(publicExport, /^ic-signing:v1:ML-DSA-87:public:/);
  assert.match(privateExport, /^ic-signing:v1:ML-DSA-87:private:/);
  assert.equal(JSON.stringify(keys.privateKey).includes(privateExport.split(":").at(-1)), false);
  const publicKey = await importPublicKey(publicExport);
  const privateKey = await importPrivateKey(privateExport);
  const signature = await sign(privateKey, message);
  assert.equal(Buffer.from(signature, "base64url").length, 4627);
  assert.equal(await verify(publicKey, message, signature), true);
  assert.equal(await verify(publicKey, new TextEncoder().encode("altered"), signature), false);
  await assert.rejects(() => sign(publicKey, message), /Invalid private signing key/);
  await assert.rejects(() => exportPublicKey(privateKey), /Invalid public signing key/);
  await assert.rejects(() => exportPrivateKey(publicKey), /Invalid private signing key/);
  await assert.rejects(() => sign({ ...privateKey }, message), /Invalid private signing key/);
});

test("trusted key selection rejects cross-algorithm verification and invalid exports", async () => {
  const pq = await generateSigningKeypair();
  const ec = await generateSigningKeypair({ algorithm: "ES256" });
  assert.equal(await verify(pq.publicKey, message, await sign(ec.privateKey, message)), false);
  assert.equal(await verify(ec.publicKey, message, await sign(pq.privateKey, message)), false);
  assert.equal(await verify(pq.publicKey, message, "invalid"), false);
  assert.equal(await verify(pq.privateKey, message, await sign(pq.privateKey, message)), false);
  await assert.rejects(() => generateSigningKeypair({ algorithm: "unknown" }), /Unsupported/);
  for (const encoded of [
    "ic-signing:v2:ML-DSA-87:public:AA",
    "ic-signing:v1:unknown:public:AA",
    "ic-signing:v1:ML-DSA-87:private:AA",
    "ic-signing:v1:ML-DSA-87:public:AA",
  ]) {
    await assert.rejects(() => importPublicKey(encoded));
  }
});

test("existing ES256 exports and tokens interoperate with native ECDSA", async () => {
  const keys = nativeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKey = await importPublicKey(
    keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
  );
  const privateKey = await importPrivateKey(
    keys.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"),
  );
  const claims = { iat: 1000, sub: "existing-user" };
  const encoded = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = nativeCrypto.sign("sha256", Buffer.from(encoded), {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  assert.deepEqual(
    await verifyToken(publicKey, `${encoded}.${signature.toString("base64url")}`),
    claims,
  );
  const created = await sign(privateKey, message);
  assert.equal(
    nativeCrypto.verify(
      "sha256",
      message,
      { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(created, "base64url"),
    ),
    true,
  );
  assert.equal(
    await exportPublicKey(publicKey),
    keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
  );
});

test("ML-DSA tokens preserve claims, reject tampering and honor expiration", async () => {
  const keys = await generateSigningKeypair();
  const token = await signToken(
    keys.privateKey,
    { role: "reader" },
    { issuedAt: 1000, expiresInSeconds: 30 },
  );
  assert.equal(token.split(".").length, 2);
  assert.equal(await verifyToken(keys.publicKey, token), null);
  assert.equal((await verifyToken(keys.publicKey, token, { checkExpiry: false })).role, "reader");
  const [, signature] = token.split(".");
  const changed = Buffer.from(JSON.stringify({ role: "admin" })).toString("base64url");
  assert.equal(await verifyToken(keys.publicKey, `${changed}.${signature}`), null);
  for (const payload of [null, [], "claims", { exp: "forever" }]) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signed = await sign(keys.privateKey, new TextEncoder().encode(encoded));
    assert.equal(await verifyToken(keys.publicKey, `${encoded}.${signed}`), null);
  }
});

test("opaque ML-DSA handles can cross copies of the signing module", async () => {
  const copy = await import("../dist/crypto/signing.js?separate-copy");
  const keys = await generateSigningKeypair();
  const signature = await copy.sign(keys.privateKey, message);
  assert.equal(await copy.verify(keys.publicKey, message, signature), true);
});

test(
  "ML-DSA-87 signatures interoperate with native Node crypto",
  { skip: typeof nativeCrypto.encapsulate !== "function" },
  async () => {
    const native = nativeCrypto.generateKeyPairSync("ml-dsa-87");
    const template = native.publicKey.export({ type: "spki", format: "der" });
    const own = await generateSigningKeypair();
    const rawPublic = Buffer.from(
      (await exportPublicKey(own.publicKey)).split(":").at(-1),
      "base64url",
    );
    const nativePublic = nativeCrypto.createPublicKey({
      key: Buffer.concat([template.subarray(0, -2592), rawPublic]),
      type: "spki",
      format: "der",
    });
    assert.equal(
      nativeCrypto.verify(
        null,
        message,
        nativePublic,
        Buffer.from(await sign(own.privateKey, message), "base64url"),
      ),
      true,
    );
    const imported = await importPublicKey(
      `ic-signing:v1:ML-DSA-87:public:${template.subarray(-2592).toString("base64url")}`,
    );
    assert.equal(
      await verify(
        imported,
        message,
        nativeCrypto.sign(null, message, native.privateKey).toString("base64url"),
      ),
      true,
    );
  },
);
