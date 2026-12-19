import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { errorResponse, RequestError, readText } from "./http.ts";

/** Shorter than this, a secret could be guessed, so the address stays switched off. */
export const minimumDeploySecretLength = 32;
// Long enough for a slow runner and a clock a little off, short enough that a copied request soon stops working.
const allowedSkewMs = 5 * 60 * 1000;
const maxBodyBytes = 4 * 1024;

const deployRequest = z
  .object({
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    ref: z.literal("refs/heads/main"),
    at: z.string().datetime(),
  })
  .strict();

/**
 * POST /api/v1/deploy: CI asks for the factory to be deployed after a merge to main. It only leaves a file in the data
 * folder; a service on the server notices it and runs scripts/deploy.sh, which pulls main itself. So a request can
 * at worst deploy main again, never another commit.
 */
export function createDeployHook({
  secret,
  dataDir,
  now = Date.now,
}: {
  secret: string | undefined;
  dataDir: string;
  now?: () => number;
}) {
  const key = secret && secret.length >= minimumDeploySecretLength ? secret : null;

  return async function handle(request: Request): Promise<Response> {
    const requestId = randomUUID();

    try {
      if (!key) {
        throw new RequestError(404, "not_found", "Not found");
      }

      if (request.method !== "POST") {
        throw new RequestError(405, "method_not_allowed", "POST is required");
      }

      const text = await readText(request, maxBodyBytes);

      if (!signedWith(key, text, request.headers.get("x-factory-signature"))) {
        throw new RequestError(401, "unauthorized", "The request is not signed");
      }

      let parsed: unknown;

      try {
        parsed = JSON.parse(text);
      } catch {
        throw new RequestError(400, "invalid_body", "Request body must be valid JSON");
      }

      const input = deployRequest.safeParse(parsed);

      if (!input.success) {
        throw new RequestError(400, "invalid_input", "Only a deploy of main can be asked for");
      }

      if (Math.abs(now() - Date.parse(input.data.at)) > allowedSkewMs) {
        throw new RequestError(401, "unauthorized", "The request is too old");
      }

      const folder = join(dataDir, "deploy");
      const file = join(folder, "request.json");
      const temporary = join(folder, `.request-${requestId}.tmp`);
      const body = { sha: input.data.sha, at: input.data.at, receivedAt: new Date(now()).toISOString() };

      await mkdir(folder, { recursive: true, mode: 0o755 });
      // Moved into place whole, so the server never reads half a request.
      await writeFile(temporary, `${JSON.stringify(body)}\n`, { mode: 0o644 });
      await rename(temporary, file);

      return Response.json({ accepted: true, requestId }, { status: 202, headers: { "cache-control": "no-store" } });
    } catch (error) {
      if (error instanceof RequestError) {
        return errorResponse(error.status, error.code, error.message, requestId);
      }

      console.error("Could not take a deploy request", { requestId });
      return errorResponse(500, "internal_error", "Could not take the deploy request", requestId);
    }
  };
}

function signedWith(key: string, body: string, header: string | null): boolean {
  const match = /^sha256=([0-9a-f]{64})$/.exec(header ?? "");

  if (!match) {
    return false;
  }

  const expected = createHmac("sha256", key).update(body).digest();

  return timingSafeEqual(Buffer.from(match[1], "hex"), expected);
}
