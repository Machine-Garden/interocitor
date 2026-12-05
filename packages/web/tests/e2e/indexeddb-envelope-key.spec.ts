import { expect, test } from "@playwright/test";

const CREDENTIAL_NAMESPACE = "test-device-custody";
const KEY_DATABASE_NAME = "test-device-envelope-keys";
const CREDS = {
  portableKey: "shared-portable-secret",
  deviceId: "device-a",
  meshId: "mesh-a",
};

test.beforeEach(async ({ page }) => {
  await page.goto("/packages/web/tests/e2e/fixtures/harness.html");
});

test("enrolled non-extractable keys protect credentials across reload", async ({ page }) => {
  const first = await page.evaluate(
    async ({ namespace, databaseName, credentials }) => {
      const { IndexedDbEnvelopeKeyProvider, createWebCredentialStore } =
        await import("/packages/web/dist/index.js");
      const provider = new IndexedDbEnvelopeKeyProvider(namespace, { databaseName });
      await provider.provision();
      const key = await provider.getKey();
      let exportError = "";
      try {
        await crypto.subtle.exportKey("raw", key);
      } catch (error) {
        exportError = (error as Error).name;
      }
      const store = createWebCredentialStore(namespace, {
        envelope: { storage: "localStorage", keyProvider: provider },
      });
      await store.save(credentials);
      const ciphertext = localStorage.getItem(`interocitor-creds-envelope:${namespace}`)!;
      return {
        extractable: key.extractable,
        exportError,
        containsSecret: ciphertext.includes(credentials.portableKey),
      };
    },
    { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME, credentials: CREDS },
  );
  expect(first).toEqual({
    extractable: false,
    exportError: "InvalidAccessError",
    containsSecret: false,
  });
  await page.reload();
  const restored = await page.evaluate(
    async ({ namespace, databaseName }) => {
      const { IndexedDbEnvelopeKeyProvider, createWebCredentialStore } =
        await import("/packages/web/dist/credential-store.js");
      const provider = new IndexedDbEnvelopeKeyProvider(namespace, { databaseName });
      return createWebCredentialStore(namespace, {
        envelope: { storage: "localStorage", keyProvider: provider },
      }).load();
    },
    { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME },
  );
  expect(restored).toEqual(CREDS);
});

test("ordinary reads and writes never provision a missing device key", async ({ page }) => {
  const observedErrors = await page.evaluate(
    async ({ namespace, databaseName }) => {
      const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
      const provider = new IndexedDbEnvelopeKeyProvider(namespace, { databaseName });
      const errors = [];
      for (const purpose of ["encrypt", "decrypt"] as const) {
        try {
          await provider.getKey(purpose);
        } catch (error) {
          errors.push((error as Error & { code: string }).code);
        }
      }
      return errors;
    },
    { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME },
  );
  expect(observedErrors).toEqual(["CREDENTIAL_UNAVAILABLE", "CREDENTIAL_UNAVAILABLE"]);
});

test("two tabs provisioning concurrently commit one effective wrapping key", async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await other.goto("/packages/web/tests/e2e/fixtures/harness.html");
  await Promise.all(
    [page, other].map((tab) =>
      tab.evaluate(
        async ({ namespace, databaseName }) => {
          const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
          await new IndexedDbEnvelopeKeyProvider(namespace, { databaseName }).provision();
        },
        { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME },
      ),
    ),
  );
  const encryptedRecord = await page.evaluate(
    async ({ namespace, databaseName }) => {
      const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
      const key = await new IndexedDbEnvelopeKeyProvider(namespace, { databaseName }).getKey();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        new TextEncoder().encode("same committed key"),
      );
      return { iv: Array.from(iv), ciphertext: Array.from(new Uint8Array(ciphertext)) };
    },
    { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME },
  );
  const plaintext = await other.evaluate(
    async ({ namespace, databaseName, encrypted }) => {
      const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
      const key = await new IndexedDbEnvelopeKeyProvider(namespace, { databaseName }).getKey();
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: new Uint8Array(encrypted.iv) },
        key,
        new Uint8Array(encrypted.ciphertext),
      );
      return new TextDecoder().decode(decrypted);
    },
    {
      namespace: CREDENTIAL_NAMESPACE,
      databaseName: KEY_DATABASE_NAME,
      encrypted: encryptedRecord,
    },
  );
  expect(plaintext).toBe("same committed key");
});

test("key loss leaves the credential ciphertext intact and fails closed", async ({ page }) => {
  const result = await page.evaluate(
    async ({ namespace, databaseName, credentials }) => {
      const { IndexedDbEnvelopeKeyProvider, createWebCredentialStore } =
        await import("/packages/web/dist/index.js");
      const provider = new IndexedDbEnvelopeKeyProvider(namespace, { databaseName });
      await provider.provision();
      const store = createWebCredentialStore(namespace, {
        envelope: { storage: "localStorage", keyProvider: provider },
      });
      await store.save(credentials);
      const before = localStorage.getItem(`interocitor-creds-envelope:${namespace}`);
      await provider.clear();
      let code = "";
      try {
        await store.load();
      } catch (error) {
        code = (error as Error & { code: string }).code;
      }
      return {
        code,
        unchanged: before === localStorage.getItem(`interocitor-creds-envelope:${namespace}`),
      };
    },
    { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME, credentials: CREDS },
  );
  expect(result).toEqual({ code: "CREDENTIAL_UNAVAILABLE", unchanged: true });
});

test("corrupt key records are rejected by reads and explicit provisioning", async ({ page }) => {
  const observedCodes = await page.evaluate(
    async ({ namespace, databaseName }) => {
      const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
      const provider = new IndexedDbEnvelopeKeyProvider(namespace, { databaseName });
      await provider.provision();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(databaseName, 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const transaction = db.transaction("keys", "readwrite");
          transaction.objectStore("keys").put({ v: 1, key: "invalid" }, namespace);
          transaction.oncomplete = () => {
            db.close();
            resolve();
          };
          transaction.onabort = () => {
            db.close();
            reject(transaction.error);
          };
        };
      });
      const codes = [];
      for (const action of [() => provider.getKey(), () => provider.provision()]) {
        try {
          await action();
        } catch (error) {
          codes.push((error as Error & { code: string }).code);
        }
      }
      return codes;
    },
    { namespace: CREDENTIAL_NAMESPACE, databaseName: KEY_DATABASE_NAME },
  );
  expect(observedCodes).toEqual(["CREDENTIAL_UNREADABLE", "CREDENTIAL_UNREADABLE"]);
});

test("credential namespaces use independent wrapping keys", async ({ page }) => {
  const result = await page.evaluate(
    async ({ databaseName }) => {
      const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
      const a = new IndexedDbEnvelopeKeyProvider("namespace-a", { databaseName });
      const b = new IndexedDbEnvelopeKeyProvider("namespace-b", { databaseName });
      await Promise.all([a.provision(), b.provision()]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        await a.getKey(),
        new Uint8Array([1, 2, 3]),
      );
      try {
        await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await b.getKey(), ciphertext);
        return "decrypted";
      } catch (error) {
        return (error as Error).name;
      }
    },
    { databaseName: KEY_DATABASE_NAME },
  );
  expect(result).toBe("OperationError");
});

test("native persistence failure aborts enrollment without publishing a substitute", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
    const provider = new IndexedDbEnvelopeKeyProvider("unavailable-clone");
    const add = IDBObjectStore.prototype.add;
    let provisionCode = "";
    IDBObjectStore.prototype.add = function () {
      throw new DOMException("Cannot clone a key", "DataCloneError");
    };
    try {
      await provider.provision();
    } catch (error) {
      provisionCode = (error as Error & { code: string }).code;
    } finally {
      IDBObjectStore.prototype.add = add;
    }
    let readCode = "";
    try {
      await provider.getKey();
    } catch (error) {
      readCode = (error as Error & { code: string }).code;
    }
    return { provisionCode, readCode };
  });
  expect(result).toEqual({
    provisionCode: "CREDENTIAL_UNAVAILABLE",
    readCode: "CREDENTIAL_UNAVAILABLE",
  });
});

test("browser denial of IndexedDB access is a credential availability failure", async ({
  page,
}) => {
  const code = await page.evaluate(async () => {
    const { IndexedDbEnvelopeKeyProvider } = await import("/packages/web/dist/index.js");
    const open = indexedDB.open;
    indexedDB.open = function () {
      throw new DOMException("Denied", "SecurityError");
    };
    try {
      await new IndexedDbEnvelopeKeyProvider("denied").getKey();
      return "accepted";
    } catch (error) {
      return (error as Error & { code: string }).code;
    } finally {
      indexedDB.open = open;
    }
  });
  expect(code).toBe("CREDENTIAL_UNAVAILABLE");
});
