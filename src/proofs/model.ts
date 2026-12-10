import { z } from "zod";

export const maxProofsPerJob = 30;
export const maxProofsPerAttempt = 10;
export const maxImageBytes = 1_048_576;
export const maxTextBytes = 65_536;
export const proofRetentionMs = 30 * 24 * 60 * 60 * 1_000;

export const proofName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);

export type ProofKind = "image" | "text";

export type ProofSummary = {
  id: string;
  generation: number;
  name: string;
  kind: ProofKind;
  type: string;
  size: number;
  createdAt: number;
};

export class InvalidProofError extends Error {}

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const jpeg = [0xff, 0xd8, 0xff];

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

/** Checks the bytes and returns the content type to serve them with. Throws InvalidProofError. */
export function checkProof(kind: ProofKind, bytes: Uint8Array): string {
  if (bytes.byteLength === 0) {
    throw new InvalidProofError("Proof is empty");
  }

  if (kind === "image") {
    if (bytes.byteLength > maxImageBytes) {
      throw new InvalidProofError("Image is too large");
    }

    if (startsWith(bytes, png)) {
      return "image/png";
    }

    if (startsWith(bytes, jpeg)) {
      return "image/jpeg";
    }

    throw new InvalidProofError("Only PNG and JPEG images are accepted");
  }

  if (bytes.byteLength > maxTextBytes) {
    throw new InvalidProofError("Text is too large");
  }

  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidProofError("Text must be UTF-8");
  }

  return "text/plain; charset=utf-8";
}

/** The kind a file name implies, or null when it is not a proof file. */
export function kindForFile(name: string): ProofKind | null {
  if (/\.(png|jpe?g)$/i.test(name)) {
    return "image";
  }

  return /\.(txt|log|md)$/i.test(name) ? "text" : null;
}
