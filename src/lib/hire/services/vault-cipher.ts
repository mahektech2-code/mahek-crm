import "server-only";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/* The Hire vault's cipher and key, on their own so the HRMS employee record seals its identity
   numbers with exactly the same key and format — and without importing the database client. */

export function keySource(): Buffer | null {
  const app = (process.env.MBOS_JWT_SECRET ?? process.env.JWT_SECRET)?.trim();
  return app ? scryptSync(app, "mahekone.hire.vault.derived", 32) : null;
}

export const vaultAvailable = () => keySource() !== null;

export function encrypt(plain: string): string {
  const k = keySource();
  if (!k) throw new Error("This deployment has no app signing secret.");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:app:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${data.toString("base64")}`;
}

export function decrypt(ciphertext: string): string {
  const [ver, , iv, tag, data] = ciphertext.split(":");
  if (ver !== "v1") throw new Error("Unknown vault format.");
  const k = keySource();
  if (!k) throw new Error("This deployment has no app signing secret.");
  const d = createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}
