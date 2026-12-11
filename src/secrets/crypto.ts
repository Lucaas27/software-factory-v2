import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

/**
 * Sealing for stored secrets: AES-256-GCM with a key provisioned separately from the database
 * (`FACTORY_SECRET_KEY`, 32 random bytes as base64url). Each value is bound to where it belongs, so a copied
 * ciphertext cannot be moved to another job or variable.
 */
export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretKeyError";
  }
}

export function parseSecretKey(value: string | undefined): Buffer | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }

  const key = Buffer.from(value, "base64url");

  if (key.length !== 32 || key.toString("base64url") !== value) {
    throw new SecretKeyError("FACTORY_SECRET_KEY must be 32 random bytes encoded as base64url");
  }

  return key;
}

export function seal(key: Buffer, plaintext: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);

  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);

  return ["v1", iv, cipher.getAuthTag(), ciphertext]
    .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
    .join(".");
}

export function open(key: Buffer, sealed: string, context: string): string {
  const [version, iv, tag, ciphertext, extra] = sealed.split(".");

  if (version !== "v1" || !iv || !tag || ciphertext === undefined || extra !== undefined) {
    throw new SecretKeyError("Stored secret has an unknown format");
  }

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));

    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));

    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretKeyError("Stored secret could not be opened with this key");
  }
}

/** A keyed fingerprint, so equality can be checked without storing anything that reveals the value. */
export function fingerprint(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("base64url");
}
