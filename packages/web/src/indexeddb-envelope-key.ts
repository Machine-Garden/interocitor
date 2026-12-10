// compass: interocitor.trust.credential-custody

import type {
  CredentialEnvelopeKeyProvider,
  CredentialEnvelopeKeyPurpose,
  CredentialEnvelopeKeyRequest,
} from "./credential-store.ts";
import {
  CredentialUnavailableError,
  CredentialUnreadableError,
  isCredentialAccessError,
} from "./webauthn.ts";

const KEY_STORE = "keys";

export interface IndexedDbEnvelopeKeyOptions {
  /** Origin-local key database. Default interocitor-device-envelope-keys. */
  databaseName?: string;
}

/**
 * Persist a non-extractable AES-256 wrapping key for one credential namespace.
 * Call provision only during enrollment. Ordinary reads never replace a missing key.
 * See ../docs/indexeddb-envelope-key.md for browser custody and recovery boundaries.
 */
export class IndexedDbEnvelopeKeyProvider implements CredentialEnvelopeKeyProvider {
  readonly envelopeKeyId = "indexeddb-device:v1";
  private readonly databaseName: string;

  constructor(
    private readonly namespace: string,
    options: IndexedDbEnvelopeKeyOptions = {},
  ) {
    this.databaseName =
      options.databaseName ?? "interocitor-device-envelope-keys";
    if (!namespace.trim() || !this.databaseName.trim()) {
      throw new TypeError(
        "Device key namespace and database name must not be empty",
      );
    }
  }

  /** Explicitly enroll this browser, reusing an existing valid key atomically. */
  async provision(): Promise<void> {
    const candidate = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    await this.access("provision", candidate);
  }

  /** Load an enrolled key. Missing, inaccessible or malformed state rejects without generating a key. */
  async getKey(
    _purpose: CredentialEnvelopeKeyPurpose = "decrypt",
    request?: CredentialEnvelopeKeyRequest,
  ): Promise<CryptoKey> {
    if (
      request &&
      (request.dbName !== this.namespace ||
        request.keyId !== this.envelopeKeyId)
    ) {
      throw new CredentialUnreadableError(
        "Device envelope key namespace or identity does not match",
        { namespace: this.namespace },
      );
    }
    const key = await this.access("read");
    if (!key)
      throw new CredentialUnavailableError(
        "Device envelope key is missing. Recover or pair this browser again",
        { namespace: this.namespace },
      );
    return key;
  }

  /** Delete this namespace's key. Existing envelopes then require recovery or pairing. */
  async clear(): Promise<void> {
    await this.access("clear");
  }

  private validate(record: unknown): CryptoKey {
    const value = record as { v?: unknown; key?: unknown } | null;
    const key = value?.key;
    if (
      value?.v !== 1 ||
      !(key instanceof CryptoKey) ||
      key.type !== "secret" ||
      key.extractable ||
      key.algorithm.name !== "AES-GCM" ||
      (key.algorithm as AesKeyAlgorithm).length !== 256 ||
      !key.usages.includes("encrypt") ||
      !key.usages.includes("decrypt")
    ) {
      throw new CredentialUnreadableError(
        "Stored device envelope key is invalid",
        {
          namespace: this.namespace,
        },
      );
    }
    return key;
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(
          new CredentialUnavailableError(
            "IndexedDB device key storage is unavailable",
            {
              namespace: this.namespace,
            },
          ),
        );
        return;
      }
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(this.databaseName, 1);
      } catch (cause) {
        reject(
          new CredentialUnavailableError(
            "Unable to open IndexedDB device keys",
            {
              namespace: this.namespace,
              cause,
            },
          ),
        );
        return;
      }
      let blocked = false;
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(KEY_STORE))
          request.result.createObjectStore(KEY_STORE);
      };
      request.onblocked = () => {
        blocked = true;
        reject(
          new CredentialUnavailableError(
            "IndexedDB device key storage is blocked",
            {
              namespace: this.namespace,
            },
          ),
        );
      };
      request.onerror = () =>
        reject(
          new CredentialUnavailableError(
            "Unable to open IndexedDB device keys",
            {
              namespace: this.namespace,
              cause: request.error,
            },
          ),
        );
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        if (blocked) database.close();
        else resolve(database);
      };
    });
  }

  private async access(
    operation: "read" | "provision" | "clear",
    candidate?: CryptoKey,
  ): Promise<CryptoKey | null> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction =
          operation === "read"
            ? database.transaction(KEY_STORE, "readonly")
            : database.transaction(KEY_STORE, "readwrite", {
                durability: "strict",
              });
      } catch (cause) {
        database.close();
        reject(
          new CredentialUnavailableError(
            "Unable to access IndexedDB device keys",
            {
              namespace: this.namespace,
              cause,
            },
          ),
        );
        return;
      }
      let result: CryptoKey | null = null;
      let failure: unknown;
      transaction.oncomplete = () => {
        database.close();
        resolve(result);
      };
      transaction.onabort = () => {
        database.close();
        reject(
          failure ??
            new CredentialUnavailableError("Device key transaction failed", {
              namespace: this.namespace,
              cause: transaction.error,
            }),
        );
      };
      const store = transaction.objectStore(KEY_STORE);
      if (operation === "clear") {
        store.delete(this.namespace);
        return;
      }
      const request = store.get(this.namespace);
      request.onsuccess = () => {
        try {
          if (request.result !== undefined)
            result = this.validate(request.result);
          else if (operation === "provision") {
            store.add({ v: 1, key: candidate }, this.namespace);
            result = candidate!;
          }
        } catch (cause) {
          failure = isCredentialAccessError(cause)
            ? cause
            : new CredentialUnavailableError(
                "Unable to persist the device envelope key",
                {
                  namespace: this.namespace,
                  cause,
                },
              );
          transaction.abort();
        }
      };
    });
  }
}
