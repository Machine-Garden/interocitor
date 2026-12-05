import { expect, test } from "@playwright/test";
import {
  attachWebDavRouteMock,
  createWebDavRouteState,
} from "../../../core/tests/e2e/helpers/webdav-route-mock";

test("an interrupted migration resumes after reload using durable checkpoints and device-wrapped credentials", async ({
  page,
  context,
}) => {
  await attachWebDavRouteMock(context, createWebDavRouteState());
  await page.goto("/packages/web/tests/e2e/fixtures/harness.html");
  await page.evaluate(() => {
    window.fetch = (
      window as unknown as { __webdavMock: { originalFetch: typeof fetch } }
    ).__webdavMock.originalFetch;
  });
  const first = await page.evaluate(async () => {
    const { Interocitor, PortablePassphraseKeySource, toFileRef } =
      await import("/packages/core/dist/index.js");
    const { WebDAVAdapter } = await import("/packages/core/dist/adapters/webdav.js");
    const { IndexedDbLocalStore, IndexedDbEnvelopeKeyProvider, createWebCredentialStore } =
      await import("/packages/web/dist/index.js");
    async function open(name: string) {
      const provider = new IndexedDbEnvelopeKeyProvider(name);
      await provider.provision();
      const adapter = new WebDAVAdapter({
        baseUrl: `${location.origin}/__webdav__`,
        auth: { username: "u", password: "p" },
      });
      const credentials = createWebCredentialStore(name, {
        envelope: { keyProvider: provider, storage: "localStorage" },
      });
      const db = new Interocitor(adapter, {
        dbName: name,
        remotePath: `/${name}`,
        localStore: new IndexedDbLocalStore(name),
        keySource: new PortablePassphraseKeySource({ credentialStore: credentials }),
        autoCompact: false,
        batchWindowMs: 60000,
        flushDebounce: 60000,
      });
      await db.connect();
      return { db, adapter };
    }
    const source = await open("browser-copy-source");
    const destination = await open("browser-copy-destination");
    const a = toFileRef("a.txt", await source.db.putFile("a.txt", "first bytes"));
    const b = toFileRef("b.txt", await source.db.putFile("b.txt", "second bytes"));
    await source.db.table("notes").put("same-id", { text: "survives", a, b });
    const write = destination.adapter.writeFile.bind(destination.adapter);
    let fileWrites = 0;
    destination.adapter.writeFile = async (path: string, data: string | Uint8Array) => {
      if (path.includes("/files/") && ++fileWrites === 2)
        throw new Error("interrupted file upload");
      return write(path, data);
    };
    try {
      await source.db.copyToNewMesh(destination.db);
      return "unexpected completion";
    } catch (error) {
      return (error as Error).message;
    }
  });
  expect(first).toContain("interrupted file upload");
  await page.reload();
  await page.evaluate(() => {
    window.fetch = (
      window as unknown as { __webdavMock: { originalFetch: typeof fetch } }
    ).__webdavMock.originalFetch;
  });
  const restored = await page.evaluate(async () => {
    const { Interocitor, PortablePassphraseKeySource } =
      await import("/packages/core/dist/index.js");
    const { WebDAVAdapter } = await import("/packages/core/dist/adapters/webdav.js");
    const { IndexedDbLocalStore, IndexedDbEnvelopeKeyProvider, createWebCredentialStore } =
      await import("/packages/web/dist/index.js");
    async function reopen(name: string) {
      const provider = new IndexedDbEnvelopeKeyProvider(name);
      const credentials = createWebCredentialStore(name, {
        envelope: { keyProvider: provider, storage: "localStorage" },
      });
      const db = new Interocitor(
        new WebDAVAdapter({
          baseUrl: `${location.origin}/__webdav__`,
          auth: { username: "u", password: "p" },
        }),
        {
          dbName: name,
          remotePath: `/${name}`,
          localStore: new IndexedDbLocalStore(name),
          keySource: new PortablePassphraseKeySource({ credentialStore: credentials }),
          autoCompact: false,
          batchWindowMs: 60000,
          flushDebounce: 60000,
        },
      );
      await db.connect();
      return db;
    }
    const source = await reopen("browser-copy-source");
    const destination = await reopen("browser-copy-destination");
    const copied = await source.copyToNewMesh(destination);
    const row = await destination.table("notes").row("same-id");
    const a = new TextDecoder().decode(await destination.getFile(row!.a));
    const b = new TextDecoder().decode(await destination.getFile(row!.b));
    await source.disconnect();
    await destination.disconnect();
    return { rows: copied.rows, files: copied.files, text: row!.text, a, b };
  });
  expect(restored).toEqual({
    rows: 1,
    files: 2,
    text: "survives",
    a: "first bytes",
    b: "second bytes",
  });
});
