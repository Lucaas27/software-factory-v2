export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  retryable = false,
): Response {
  return Response.json(
    { error: { code, message, requestId, retryable } },
    { status, headers: { "cache-control": "no-store" } },
  );
}

export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const text = await readText(request, maxBytes);

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RequestError(400, "invalid_body", "Request body must be valid JSON");
  }
}

/** A JSON request's body as it was sent, for checking a signature made over its bytes. */
export async function readText(request: Request, maxBytes: number): Promise<string> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();

  if (contentType !== "application/json") {
    throw new RequestError(415, "unsupported_media_type", "Expected application/json");
  }

  const length = request.headers.get("content-length");

  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new RequestError(413, "body_too_large", "Request body exceeds the limit");
  }

  if (!request.body) {
    throw new RequestError(400, "invalid_body", "Request body is required");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      total += value.byteLength;

      if (total > maxBytes) {
        await reader.cancel();
        throw new RequestError(413, "body_too_large", "Request body exceeds the limit");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new RequestError(400, "invalid_body", "Request body must be valid JSON");
  }
}
