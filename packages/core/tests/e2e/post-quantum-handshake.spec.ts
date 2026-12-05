import { expect, test } from "@playwright/test";

for (const intent of ["share", "join"] as const) {
  test(`ML-KEM-1024 ${intent} pairing works through the browser public entry point`, async ({
    page,
  }) => {
    await page.goto("/packages/core/tests/e2e/fixtures/harness.html");
    const result = await page.evaluate(async (pairingIntent) => {
      const {
        generateShareQR,
        generateJoinQR,
        handleScannedQR,
        decodeQRPayload,
        generateRecoveryPhrase,
        validateRecoveryPhrase,
      } = await import("/packages/core/dist/index.js");
      const { MemoryAdapter } = await import("/packages/core/dist/adapters/memory.js");
      const adapter = new MemoryAdapter();
      const credentials = {
        remotePath: "/existing-mesh",
        passphrase: "portable",
        connectionConfig: "secret",
      };
      const common = { adapter, relayBase: "/relay", pollIntervalMs: 1, timeoutMs: 2000 };
      const offer =
        pairingIntent === "share"
          ? await generateShareQR({ ...common, ...credentials })
          : await generateJoinQR(common);
      const [, received] =
        "complete" in offer
          ? await Promise.all([
              offer.complete(),
              handleScannedQR({ ...common, payload: decodeQRPayload(offer.qrEncoded) }),
            ])
          : await Promise.all([
              handleScannedQR({
                ...common,
                payload: decodeQRPayload(offer.qrEncoded),
                ownCredentials: credentials,
              }),
              offer.credentials,
            ]);
      const phrase = generateRecoveryPhrase();
      return {
        suite: offer.qrPayload.suite,
        received,
        validPhrase: validateRecoveryPhrase(phrase),
        qrBytes: offer.qrEncoded.length,
      };
    }, intent);
    expect(result.suite).toBe("ML-KEM-1024");
    expect(result.received).toEqual({
      remotePath: "/existing-mesh",
      passphrase: "portable",
      connectionConfig: "secret",
    });
    expect(result.validPhrase).toBe(true);
    expect(result.qrBytes).toBeLessThan(2953);
  });
}
