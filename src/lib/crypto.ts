import crypto from "node:crypto";

/**
 * Tokens are encrypted at rest with AES-256-GCM.
 *
 * The key derives from APP_SECRET when it is set, otherwise from DATABASE_URL so
 * a local sandbox works with no extra setup.
 *
 * There used to be a third fallback here — a hardcoded string committed to this
 * public repository. On a deployment with neither variable set, that meant every
 * Deriv token was encrypted with a key anyone reading GitHub could reproduce.
 * It only looked harmless because such a deployment also has no durable database
 * and therefore stores nothing at all; the moment a DATABASE_URL was added, real
 * credentials would have been encrypted with a public key.
 *
 * So the fallback is gone. Without APP_SECRET or DATABASE_URL there is no key,
 * and encrypting refuses rather than pretending. Failing a store is recoverable.
 * Silently storing a token under a world-readable key is not.
 */
const DEV_KEY_SOURCE: string | null = process.env.APP_SECRET
  ? process.env.APP_SECRET
  : process.env.DATABASE_URL
    ? process.env.DATABASE_URL
    : null;

export const hasEncryptionKey = DEV_KEY_SOURCE !== null;

const KEY = DEV_KEY_SOURCE === null ? null : crypto.createHash("sha256").update(DEV_KEY_SOURCE).digest();

const MISSING_KEY_MESSAGE =
  "APP_SECRET is not set, so Deriv credentials cannot be encrypted safely. " +
  "Set APP_SECRET to a long random string in the deployment environment and redeploy.";

/** Raised when a store is attempted with no encryption key configured. */
export class EncryptionUnavailableError extends Error {
  constructor() {
    super(MISSING_KEY_MESSAGE);
    this.name = "EncryptionUnavailableError";
  }
}

export function encryptToken(token: string): string {
  if (KEY === null) throw new EncryptionUnavailableError();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptToken(payload: string): string {
  // No key means nothing can have been written with one; an empty result is the
  // honest answer and keeps callers' existing "could not decrypt" handling true.
  if (KEY === null) return "";
  try {
    const [version, ivPart, tagPart, dataPart] = payload.split(".");
    if (version !== "v1" || !ivPart || !tagPart || !dataPart) return "";
    const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(ivPart, "base64url"));
    decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function maskToken(token: string): string {
  if (!token) return "";
  if (token.length <= 8) return "••••";
  return `${token.slice(0, 4)}••••${token.slice(-4)}`;
}
