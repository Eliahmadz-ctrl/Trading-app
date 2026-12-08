import crypto from "node:crypto";

/**
 * Tokens are encrypted at rest with AES-256-GCM. The key derives from APP_SECRET
 * if provided, otherwise from the local DATABASE_URL so the sandbox works out of
 * the box. Set APP_SECRET in production before storing real-money tokens.
 */
const KEY_SOURCE = process.env.APP_SECRET || process.env.DATABASE_URL || "pulsebot-local-development-key";
const KEY = crypto.createHash("sha256").update(KEY_SOURCE).digest();

export function encryptToken(token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptToken(payload: string): string {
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
