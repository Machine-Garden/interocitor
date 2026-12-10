/**
 * Pairing invitation encoding. ML-KEM invitations use compact pq3 metadata
 * and public-key segments. Classical invitations use base64url JSON. Treat
 * either complete invitation as a short-lived capability.
 */

import { base64UrlToBytes, bytesToBase64Url } from "../crypto/base64.ts";
import { snapshotPairingCapabilities, type PairingCapabilities } from "./capabilities.ts";
import { assertValidHandshakeId } from "./handshake-id.ts";

export type HandshakeIntent = "share" | "join";
export type PairingSuite = "ML-KEM-1024" | "ECDH-P256";

export interface HandshakeQRPayload {
  /** ML-KEM-1024 invitations carry this marker. Its absence identifies classical pairing. */
  suite?: "ML-KEM-1024";
  /** Absolute expiry in Unix milliseconds, required for post-quantum invitations. */
  expiresAt?: number;
  /**
   * Intent of the QR *generator*:
   *   "share" → generator has the mesh credentials and will push them.
   *   "join"  → generator wants credentials pushed to it.
   */
  intent: HandshakeIntent;
  /**
   * URL-safe path segment scoping relay files on the shared backend. Core
   * generators use a random 24-character lowercase-hex value.
   * This is the public "cloud piece" and provides no decryption key or
   * authorization by itself.
   */
  handshakeId: string;
  /**
   * Generator's public key: raw ML-KEM-1024 bytes, or classical P-256 SPKI, in base64url.
   * This is the invitation piece. It may arrive through a scanned QR or a
   * copied pair URL. The scanner uses it to establish the shared wrapping key.
   */
  generatorPub: string;
  /**
   * Opaque backend connection config produced by adapter.getHandshakeConfig().
   *
   * Tells the scanner how to reach the same backend as the generator so
   * they can exchange relay files. Must NOT contain credentials.
   *
   * Present for adapters where the backend address is not known to the app
   * in advance (WebDAV, Google Drive, sharded CF workers, …).
   * Absent when the backend is fixed and app-global (e.g. a single CF worker
   * whose URL is baked into the binary).
   *
   * The application uses this value to construct/authenticate the matching
   * adapter, or handles it through the high-level `adapterFromConfig`
   * callback, before starting the relay exchange.
   */
  adapterConfig?: string;
  /** Pairing features advertised and required by the QR generator. */
  capabilities?: PairingCapabilities;
}

/** @internal Validate a runtime handshake intent before relay I/O. */
export function assertHandshakeIntent(value: unknown): asserts value is HandshakeIntent {
  if (value !== "share" && value !== "join") {
    throw new TypeError("Invalid handshake intent");
  }
}

/** @internal Validate and freeze a programmatic or decoded QR payload. */
export function snapshotHandshakeQRPayload(value: unknown): HandshakeQRPayload {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid handshake QR payload");
  }

  let intent: unknown;
  let handshakeId: unknown;
  let generatorPub: unknown;
  let adapterConfig: unknown;
  let capabilities: unknown;
  let suite: unknown;
  let expiresAt: unknown;
  try {
    const record = value as Record<string, unknown>;
    intent = record.intent;
    handshakeId = record.handshakeId;
    generatorPub = record.generatorPub;
    adapterConfig = record.adapterConfig;
    capabilities = record.capabilities;
    suite = record.suite;
    expiresAt = record.expiresAt;
  } catch {
    throw new TypeError("Invalid handshake QR payload");
  }

  assertHandshakeIntent(intent);
  assertValidHandshakeId(handshakeId);
  if (
    typeof generatorPub !== "string" ||
    (suite !== undefined && suite !== "ML-KEM-1024") ||
    (suite === "ML-KEM-1024" &&
      (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt))) ||
    (adapterConfig !== undefined && typeof adapterConfig !== "string")
  ) {
    throw new TypeError("Invalid handshake QR payload");
  }

  const capabilityProfile =
    capabilities === undefined ? undefined : snapshotPairingCapabilities(capabilities);
  return Object.freeze({
    ...(suite === "ML-KEM-1024" && { suite }),
    ...(suite === "ML-KEM-1024" && { expiresAt: expiresAt as number }),
    intent,
    handshakeId,
    generatorPub,
    ...(adapterConfig !== undefined && { adapterConfig }),
    ...(capabilityProfile !== undefined && { capabilities: capabilityProfile }),
  });
}

/** Validate and encode only the declared public invitation fields. */
export function encodeQRPayload(payload: HandshakeQRPayload): string {
  let stablePayload: HandshakeQRPayload;
  try {
    stablePayload = snapshotHandshakeQRPayload(payload);
  } catch {
    throw new Error("Invalid handshake QR payload");
  }
  const json = JSON.stringify(stablePayload);
  if (stablePayload.suite === "ML-KEM-1024") {
    const { generatorPub, ...metadata } = stablePayload;
    return `pq3.${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(metadata)))}.${generatorPub}`;
  }
  return bytesToBase64Url(new TextEncoder().encode(json));
}

/** Decode a compact URL-safe base64 string back to HandshakeQRPayload. */
export function decodeQRPayload(encoded: string): HandshakeQRPayload {
  if (encoded.length > 32_768) throw new Error("Invalid handshake QR payload");
  if (encoded.startsWith("pq3.")) {
    const parts = encoded.split(".");
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[2])) {
      throw new Error("Invalid handshake QR payload");
    }
    try {
      const metadata = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
      if (metadata?.suite !== "ML-KEM-1024") throw new Error("Unsupported suite");
      return snapshotHandshakeQRPayload({ ...metadata, generatorPub: parts[2] });
    } catch {
      throw new Error("Invalid handshake QR payload");
    }
  }
  const json = new TextDecoder().decode(base64UrlToBytes(encoded));
  const payload = JSON.parse(json) as unknown;

  try {
    return snapshotHandshakeQRPayload(payload);
  } catch {
    throw new Error("Invalid handshake QR payload");
  }
}

/**
 * Build a full join URL with the handshake payload in the fragment.
 * The fragment is never sent to any server.
 */
export function buildPairUrl(baseUrl: string, payload: HandshakeQRPayload): string {
  const encoded = encodeQRPayload(payload);
  const base = baseUrl.replace(/#.*$/, "");
  return `${base}#hs=${encoded}`;
}

/**
 * Extract and decode a HandshakeQRPayload from a URL fragment string.
 * Pass the URL fragment string directly.
 * Returns null if no #hs= fragment is present.
 */
export function parseQRFromUrl(hash: string): HandshakeQRPayload | null {
  const match = hash.match(/(?:^|[#&])hs=([A-Za-z0-9_.-]+)/);
  if (!match) return null;
  try {
    return decodeQRPayload(match[1]);
  } catch {
    return null;
  }
}
