import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createFakeMailer } from "../mailer/fake.ts";
import { createAuth } from "./auth.ts";

const base = "http://localhost:8787";

describe("auth switched off", () => {
  it("answers every auth route with 404 sign_in_is_off", async () => {
    const auth = createAuth({ enabled: false, mailer: createFakeMailer() });
    for (const [method, path] of [
      ["POST", "/api/auth/email-otp/send-verification-otp"],
      ["POST", "/api/auth/sign-in/social"],
      ["GET", "/api/auth/get-session"],
      ["GET", "/api/auth/anything/else"],
    ]) {
      const res = await auth.handler(new Request(`${base}${path}`, { method }));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "sign_in_is_off" });
    }
  });
});

describe("auth switched on", () => {
  const options = (mailer: ReturnType<typeof createFakeMailer>) => ({
    enabled: true,
    mailer,
    database: env.DB,
    secret: "test-secret-test-secret-test-secret-0000",
    baseURL: base,
  });

  it("sends exactly one email holding a 6-digit code", async () => {
    const mailer = createFakeMailer();
    const auth = createAuth(options(mailer));
    const res = await auth.handler(
      new Request(`${base}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email: "person@example.com", type: "sign-in" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.to).toBe("person@example.com");
    expect(mailer.sent[0]?.text).toMatch(/\b\d{6}\b/);
  });

  it("has no password sign-in", async () => {
    const auth = createAuth(options(createFakeMailer()));
    const res = await auth.handler(
      new Request(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email: "person@example.com", password: "password-1234" }),
      }),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
