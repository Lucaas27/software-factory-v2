import { createHmac, timingSafeEqual } from "node:crypto";

// What a job shows the gateway. It names one attempt and is worth nothing once that attempt ends; being derived from
// the factory's key, it needs no storage and survives a restart of either side.

function sign(key: Buffer, attemptId: string): string {
  return createHmac("sha256", key).update(`job-pass:${attemptId}`).digest("base64url");
}

export function jobPass(key: Buffer, attemptId: string): string {
  return `${attemptId}.${sign(key, attemptId)}`;
}

export function attemptIdFrom(key: Buffer, pass: string): string | null {
  const [attemptId, signature, rest] = pass.split(".");

  if (!attemptId || !signature || rest !== undefined) {
    return null;
  }

  const expected = Buffer.from(sign(key, attemptId));
  const given = Buffer.from(signature);

  return given.length === expected.length && timingSafeEqual(given, expected) ? attemptId : null;
}
