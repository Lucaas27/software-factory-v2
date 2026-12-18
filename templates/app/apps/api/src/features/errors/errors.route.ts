import { Hono } from "hono";

const MAX_BODY_BYTES = 8192;
const MAX_PER_MINUTE = 30;

// One isolate, one counter: a rough cap is enough to stop a crash loop eating the free request allowance.
let bucket = { minute: 0, count: 0 };

// Reads at most MAX_BODY_BYTES. Content-Length is only a hint, so the bytes are counted as they arrive and the
// stream is cancelled the moment the cap is passed. Returns null when the body is too big.
async function readCapped(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(all);
}

export function resetErrorsLimit() {
  bucket = { minute: 0, count: 0 };
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

// Phones report their errors here. Only the fields below are logged, never headers, and nothing is echoed back.
export const errorsRoute = new Hono().post("/errors", async (c) => {
  const minute = Math.floor(Date.now() / 60_000);
  if (bucket.minute !== minute) bucket = { minute, count: 0 };
  if (bucket.count >= MAX_PER_MINUTE) return c.body(null, 429);
  bucket.count += 1;

  const raw = await readCapped(c.req.raw);
  if (raw === null) return c.body(null, 413);

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.body(null, 400);
  }
  const report = body as Record<string, unknown> | null;
  if (typeof report !== "object" || report === null || typeof report.message !== "string" || report.message === "")
    return c.body(null, 400);

  console.error(
    JSON.stringify({
      kind: "phone-error",
      message: text(report.message, 500),
      stack: text(report.stack, 2000),
      fatal: typeof report.fatal === "boolean" ? report.fatal : undefined,
      version: text(report.version, 100),
      updateId: text(report.updateId, 100),
    }),
  );
  return c.body(null, 204);
});
