import { Hono } from "hono";

const MAX_BODY_BYTES = 8192;
const MAX_PER_MINUTE = 30;

// One isolate, one counter: a rough cap is enough to stop a crash loop eating the free request allowance.
let window = { minute: 0, count: 0 };

export function resetErrorsLimit() {
  window = { minute: 0, count: 0 };
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

// Phones report their errors here. Only the fields below are logged, never headers, and nothing is echoed back.
export const errorsRoute = new Hono().post("/errors", async (c) => {
  const minute = Math.floor(Date.now() / 60_000);
  if (window.minute !== minute) window = { minute, count: 0 };
  if (window.count >= MAX_PER_MINUTE) return c.body(null, 429);
  window.count += 1;

  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return c.body(null, 413);

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.body(null, 400);
  }
  const report = body as Record<string, unknown> | null;
  if (typeof report !== "object" || report === null || typeof report.message !== "string") return c.body(null, 400);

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
