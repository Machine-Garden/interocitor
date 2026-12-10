// compass: interocitor.trust.signing

/**
 * Raw signatures and two-part tokens. New keys use ML-DSA-87. Imported ES256
 * keys retain classical verification. The trusted key selects the algorithm.
 * See ../../docs/signing.md for formats, custody and trust establishment.
 */

const ECDSA_PARAMS = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN_ALGO = { name: "ECDSA", hash: "SHA-256" } as const;

import { base64UrlToBytes as b64urlToUint8, bytesToBase64Url as uint8ToB64url } from "./base64.ts";
import { asBufferSource } from "./bytes.ts";
import { ml_dsa87 } from "./post-quantum-signing.ts";

const toBuffer = asBufferSource;

export type SigningAlgorithm = "ML-DSA-87" | "ES256";

/** Opaque in-memory handle. Export secret material explicitly through exportPrivateKey. */
export interface PostQuantumSigningKey {
  readonly algorithm: "ML-DSA-87";
  readonly type: "public" | "private";
}

export type SigningKey = CryptoKey | PostQuantumSigningKey;

export interface SigningKeyPair {
  publicKey: SigningKey;
  privateKey: SigningKey;
}

export interface GenerateSigningKeypairOptions {
  /** Default ML-DSA-87. Select ES256 to issue classical signatures. */
  algorithm?: SigningAlgorithm;
}

// Realm-wide symbol, so handles cross duplicated copies of this module. The
// material property is non-configurable on a frozen handle, so its bytes cannot
// be swapped after creation. Each read returns a fresh copy. Symbol keys are
// skipped by JSON and structured clone, which yields a dead handle.
const POST_QUANTUM_MATERIAL = Symbol.for("interocitor.core.crypto.ml-dsa-material.v1");

function isPostQuantumKey(key: SigningKey): key is PostQuantumSigningKey {
  return key.algorithm === "ML-DSA-87";
}

function holdPostQuantumKey(bytes: Uint8Array, type: "public" | "private"): PostQuantumSigningKey {
  const held = new Uint8Array(bytes);
  const key = { algorithm: "ML-DSA-87", type } as const;
  Object.defineProperty(key, POST_QUANTUM_MATERIAL, {
    get: Object.freeze(() => new Uint8Array(held)),
    enumerable: false,
    configurable: false,
  });
  return Object.freeze(key);
}

function postQuantumMaterial(key: PostQuantumSigningKey, type: "public" | "private"): Uint8Array {
  // Own property only: a dead handle must not inherit material from a prototype.
  const bytes: unknown = Object.getOwnPropertyDescriptor(key, POST_QUANTUM_MATERIAL)?.get?.();
  if (key.type !== type || !(bytes instanceof Uint8Array))
    throw new TypeError(`Invalid ${type} signing key`);
  return bytes;
}

function importPostQuantumKey(encoded: string, type: "public" | "private"): PostQuantumSigningKey {
  const prefix = `ic-signing:v1:ML-DSA-87:${type}:`;
  if (!encoded.startsWith(prefix)) throw new TypeError("Unsupported signing key format or kind");
  const body = encoded.slice(prefix.length);
  const bytes = b64urlToUint8(body);
  const length = type === "public" ? ml_dsa87.lengths.publicKey : ml_dsa87.lengths.secretKey;
  if (bytes.length !== length || uint8ToB64url(bytes) !== body)
    throw new TypeError("Invalid ML-DSA-87 signing key");
  return holdPostQuantumKey(bytes, type);
}

// ─── Key generation & transport ──────────────────────────────────────

/** Generate ML-DSA-87 keys by default. Select ES256 explicitly for classical signing. */
export async function generateSigningKeypair(
  options: GenerateSigningKeypairOptions = {},
): Promise<SigningKeyPair> {
  if (options.algorithm === "ES256")
    return crypto.subtle.generateKey(ECDSA_PARAMS, true, ["sign", "verify"]);
  if (options.algorithm !== undefined && options.algorithm !== "ML-DSA-87")
    throw new TypeError("Unsupported signing algorithm");
  const { publicKey, secretKey } = ml_dsa87.keygen();
  return {
    publicKey: holdPostQuantumKey(publicKey, "public"),
    privateKey: holdPostQuantumKey(secretKey, "private"),
  };
}

/** Export a versioned ML-DSA public key or base64url ES256 SPKI. */
export async function exportPublicKey(key: SigningKey): Promise<string> {
  if (isPostQuantumKey(key))
    return `ic-signing:v1:ML-DSA-87:public:${uint8ToB64url(postQuantumMaterial(key, "public"))}`;
  return uint8ToB64url(new Uint8Array(await crypto.subtle.exportKey("spki", key)));
}

/** Import an exported public key. Its trusted format selects the verification algorithm. */
export async function importPublicKey(spki: string): Promise<SigningKey> {
  if (typeof spki !== "string") throw new TypeError("Unsupported signing key format or kind");
  if (spki.startsWith("ic-signing:")) return importPostQuantumKey(spki, "public");
  return crypto.subtle.importKey("spki", toBuffer(b64urlToUint8(spki)), ECDSA_PARAMS, true, [
    "verify",
  ]);
}

/** Export a versioned ML-DSA private key or base64url ES256 PKCS8. Keep the result secret. */
export async function exportPrivateKey(key: SigningKey): Promise<string> {
  if (isPostQuantumKey(key))
    return `ic-signing:v1:ML-DSA-87:private:${uint8ToB64url(postQuantumMaterial(key, "private"))}`;
  return uint8ToB64url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", key)));
}

/** Import a private key produced by exportPrivateKey, rejecting unknown versions and algorithms. */
export async function importPrivateKey(pkcs8: string): Promise<SigningKey> {
  if (typeof pkcs8 !== "string") throw new TypeError("Unsupported signing key format or kind");
  if (pkcs8.startsWith("ic-signing:")) return importPostQuantumKey(pkcs8, "private");
  return crypto.subtle.importKey("pkcs8", toBuffer(b64urlToUint8(pkcs8)), ECDSA_PARAMS, true, [
    "sign",
  ]);
}

// ─── Raw byte signing ────────────────────────────────────────────────

/** Sign bytes with the key's algorithm and return a base64url signature. */
export async function sign(privateKey: SigningKey, data: Uint8Array): Promise<string> {
  if (isPostQuantumKey(privateKey))
    return uint8ToB64url(ml_dsa87.sign(data, postQuantumMaterial(privateKey, "private")));
  const sig = await crypto.subtle.sign(SIGN_ALGO, privateKey, toBuffer(data));
  return uint8ToB64url(new Uint8Array(sig));
}

/** Verify a base64url signature over raw bytes. */
export async function verify(
  publicKey: SigningKey,
  data: Uint8Array,
  signature: string,
): Promise<boolean> {
  try {
    if (isPostQuantumKey(publicKey))
      return ml_dsa87.verify(
        b64urlToUint8(signature),
        data,
        postQuantumMaterial(publicKey, "public"),
      );
    return await crypto.subtle.verify(
      SIGN_ALGO,
      publicKey,
      toBuffer(b64urlToUint8(signature)),
      toBuffer(data),
    );
  } catch {
    return false;
  }
}

// ─── Token (JWT-shaped, on our terms) ────────────────────────────────

export type SignedClaims = Record<string, unknown>;

export interface SignTokenOptions {
  /** Seconds until expiry. When set, an `exp` claim (epoch seconds) is added. */
  expiresInSeconds?: number;
  /** Override the issued-at time (epoch seconds). Defaults to now. */
  issuedAt?: number;
}

export interface VerifyTokenOptions {
  /** Reject tokens whose `exp` is in the past. Default: true. */
  checkExpiry?: boolean;
  /** Clock-skew tolerance in seconds when checking `exp`. Default: 0. */
  toleranceSeconds?: number;
}

/**
 * Create a compact signed token: `base64url(claims).base64url(signature)`.
 *
 * The signed bytes are exactly the encoded-claims segment, so verification is
 * unambiguous and there is no header to tamper with. The trusted key selects
 * the algorithm, which is never read from the token.
 */
export async function signToken(
  privateKey: SigningKey,
  claims: SignedClaims,
  options: SignTokenOptions = {},
): Promise<string> {
  const now = options.issuedAt ?? Math.floor(Date.now() / 1000);
  const body: SignedClaims = { iat: now, ...claims };
  if (options.expiresInSeconds !== undefined) {
    body.exp = now + options.expiresInSeconds;
  }
  const encodedClaims = uint8ToB64url(new TextEncoder().encode(JSON.stringify(body)));
  const signingInput = new TextEncoder().encode(encodedClaims);
  const signature = await sign(privateKey, signingInput);
  return `${encodedClaims}.${signature}`;
}

/**
 * Verify a token produced by signToken and return its claims, or `null` if the
 * signature is invalid, the token is malformed, or it has expired.
 */
export async function verifyToken(
  publicKey: SigningKey,
  token: string,
  options: VerifyTokenOptions = {},
): Promise<SignedClaims | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const encodedClaims = token.slice(0, dot);
  const signature = token.slice(dot + 1);

  const ok = await verify(publicKey, new TextEncoder().encode(encodedClaims), signature);
  if (!ok) return null;

  let claims: SignedClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlToUint8(encodedClaims))) as SignedClaims;
    if (typeof claims !== "object" || claims === null || Array.isArray(claims)) return null;
  } catch {
    return null;
  }

  const checkExpiry = options.checkExpiry ?? true;
  if (claims.exp !== undefined && (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)))
    return null;
  if (checkExpiry && typeof claims.exp === "number") {
    const now = Math.floor(Date.now() / 1000);
    if (now > claims.exp + (options.toleranceSeconds ?? 0)) return null;
  }

  return claims;
}
