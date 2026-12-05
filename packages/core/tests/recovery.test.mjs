import assert from "node:assert/strict";
import test from "node:test";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  generateRecoveryPhrase,
  validateRecoveryPhrase,
  createRecoveryWrapper,
  publishRecoveryWrapper,
  recoverMeshCredentials,
  recoveryLocator,
  unwrapRecoveryWrapper,
} from "../dist/crypto/recovery.js";
import { MemoryAdapter } from "../dist/adapters/memory.js";

const phrase =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const anotherPhrase = "legal winner thank year wave sausage worth useful legal winner thank yellow";

test("generated recovery phrases carry 256 bits and open the existing wrapper format", async () => {
  const generated = generateRecoveryPhrase();
  assert.equal(generated.split(" ").length, 24);
  assert.equal(mnemonicToEntropy(generated, wordlist).length, 32);
  assert.equal(validateRecoveryPhrase(generated), true);
  assert.notEqual(generateRecoveryPhrase(), generated);

  const credentials = { remotePath: "/mesh", portableKey: "existing-portable-material" };
  const wrapper = await createRecoveryWrapper(generated, credentials);
  assert.equal(wrapper.v, 1);
  assert.deepEqual(
    await unwrapRecoveryWrapper(`  ${generated.replaceAll(" ", "\n")}  `, wrapper),
    credentials,
  );
});

test("recovery validation checks length and checksum without changing accepted wrapper phrases", async () => {
  const vector = `${"abandon ".repeat(23)}art`;
  assert.equal(validateRecoveryPhrase(vector), true);
  assert.equal(validateRecoveryPhrase(`  ${vector.replaceAll(" ", "  ")}  `), true);
  assert.equal(validateRecoveryPhrase("abandon ".repeat(24).trim()), false);
  assert.equal(validateRecoveryPhrase(phrase), false);
  assert.equal(validateRecoveryPhrase(""), false);
  assert.equal(validateRecoveryPhrase(`${"unknown ".repeat(23)}art`), false);

  const credentials = { remotePath: "/existing-mesh", portableKey: "existing-key" };
  const existing = await createRecoveryWrapper(phrase, credentials);
  assert.deepEqual(await unwrapRecoveryWrapper(phrase, existing), credentials);
});

test("a recovery phrase publishes opaque mesh credentials and restores them without a mesh id", async () => {
  const adapter = new MemoryAdapter();
  const credentials = {
    remotePath: "/case-vault/mesh-a",
    portableKey: "4f3jvRY3nUCGz6ey45nY14B6AxRrz9q2QohRMWDFDT8",
    meshId: "mesh_a",
  };

  assert.equal(phrase.split(" ").length, 12);
  const wrapper = await createRecoveryWrapper(phrase, credentials);
  assert.equal(wrapper.locator, await recoveryLocator(phrase));
  assert.notEqual(wrapper.locator, phrase);
  assert.notEqual(wrapper.ciphertext.includes(credentials.portableKey), true);

  await publishRecoveryWrapper(adapter, wrapper);
  assert.deepEqual(await recoverMeshCredentials(adapter, phrase), credentials);
  assert.deepEqual(await unwrapRecoveryWrapper(phrase, wrapper), credentials);

  const dump = adapter.dump();
  assert.ok(dump[`/.interocitor/recovery/${wrapper.locator}.json`]);
  assert.equal(JSON.stringify(dump).includes(phrase), false);
  assert.equal(JSON.stringify(dump).includes(credentials.portableKey), false);
});

test("a different phrase cannot unlock a recovery wrapper", async () => {
  const wrapper = await createRecoveryWrapper(phrase, {
    remotePath: "/mesh",
    portableKey: "4f3jvRY3nUCGz6ey45nY14B6AxRrz9q2QohRMWDFDT8",
  });

  await assert.rejects(
    () => unwrapRecoveryWrapper(anotherPhrase, wrapper),
    /does not match this wrapper/,
  );
});
