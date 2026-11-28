import crypto from "node:crypto";

export const TOKEN_PREFIX = "hadron1";
export const MAX_GRACE_DAYS = 30;
export const DEFAULT_TOKEN_TTL_SECS = 35 * 86_400;

export const PLUS_FEATURES = [
  "cloud-sync",
  "privacy-relay",
  "email-aliases",
  "cloud-watchers",
  "live-boosts",
  "managed-ai",
  "adfree-search",
] as const;

export interface EntitlementPayload {
  sub: string;
  plan: string;
  features: string[];
  iat: number;
  exp: number;
  grace_days: number;
}

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Parse either a 64-char hex 32-byte seed or a PKCS#8 PEM Ed25519 private key. */
export function parsePrivateKey(rawKey: string): crypto.KeyObject {
  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const seed = Buffer.from(trimmed, "hex");
    const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
    return crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  }
  return crypto.createPrivateKey(trimmed);
}

/** Parse either a 64-char hex raw 32-byte Ed25519 public key or an SPKI PEM string. */
export function parsePublicKey(rawKey: string): crypto.KeyObject {
  const trimmed = rawKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const raw = Buffer.from(trimmed, "hex");
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
    return crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  }
  return crypto.createPublicKey(trimmed);
}

/** Derive the raw 32-byte lowercase hex verifying key matching `HADRON_PLUS_PUBKEY_HEX`. */
export function derivePublicKeyHex(privateKeyOrSeed: string): string {
  const priv = parsePrivateKey(privateKeyOrSeed);
  const pub = crypto.createPublicKey(priv);
  const der = pub.export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(der.length - 32).toString("hex");
}

/** Generate a fresh Ed25519 keypair represented as 32-byte lowercase hex seeds. */
export function generateEd25519KeypairHex(): {
  privateSeedHex: string;
  publicKeyHex: string;
} {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const pubDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return {
    privateSeedHex: privDer.subarray(privDer.length - 32).toString("hex"),
    publicKeyHex: pubDer.subarray(pubDer.length - 32).toString("hex"),
  };
}

/** Mint a `hadron1.<b64url_payload>.<b64url_sig>` token compatible with `crates/flux-core/src/license.rs`. */
export function mintEntitlementToken(
  privateKeyRaw: string,
  opts: {
    sub: string;
    plan?: string;
    features?: string[];
    iat?: number;
    exp?: number;
    graceDays?: number;
  },
): string {
  const now = Math.floor(Date.now() / 1000);
  const iat = opts.iat ?? now;
  const exp = opts.exp ?? iat + DEFAULT_TOKEN_TTL_SECS;
  const grace_days = Math.min(MAX_GRACE_DAYS, Math.max(0, opts.graceDays ?? MAX_GRACE_DAYS));
  const payload: EntitlementPayload = {
    sub: opts.sub.trim(),
    plan: (opts.plan ?? "plus").trim() || "plus",
    features: opts.features && opts.features.length > 0 ? opts.features : [...PLUS_FEATURES],
    iat,
    exp,
    grace_days,
  };
  if (!payload.sub) {
    throw new Error("entitlement subject cannot be empty");
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const priv = parsePrivateKey(privateKeyRaw);
  const sig = crypto.sign(null, Buffer.from(payloadB64, "ascii"), priv);
  return `${TOKEN_PREFIX}.${payloadB64}.${sig.toString("base64url")}`;
}

/** Verify a `hadron1.*` token and enforce expiry + 30-day offline grace window. */
export function verifyEntitlementToken(
  rawToken: string,
  publicKeyRaw: string,
  nowSecs = Math.floor(Date.now() / 1000),
): { payload: EntitlementPayload; inGrace: boolean } {
  const parts = rawToken.trim().split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    throw new Error("invalid token format (expected hadron1.<payload>.<sig>)");
  }
  const [, payloadB64, sigB64] = parts;
  const sig = Buffer.from(sigB64, "base64url");
  if (sig.length !== 64) {
    throw new Error("invalid Ed25519 signature length");
  }
  const pub = parsePublicKey(publicKeyRaw);
  const valid = crypto.verify(null, Buffer.from(payloadB64, "ascii"), pub, sig);
  if (!valid) {
    throw new Error("signature verification failed");
  }
  const payload = JSON.parse(
    Buffer.from(payloadB64, "base64url").toString("utf8"),
  ) as EntitlementPayload;
  if (!payload || typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new Error("entitlement missing subject");
  }
  if (nowSecs <= payload.exp) {
    return { payload, inGrace: false };
  }
  const graceSecs = Math.min(MAX_GRACE_DAYS, Number(payload.grace_days ?? MAX_GRACE_DAYS)) * 86_400;
  if (nowSecs <= payload.exp + graceSecs) {
    return { payload, inGrace: true };
  }
  throw new Error("subscription token expired past offline grace window");
}

/** Stable pseudonymous SHA-256 document key for a subscriber subject. */
export function subHash(sub: string): string {
  return crypto.createHash("sha256").update(sub.trim().toLowerCase()).digest("hex");
}
