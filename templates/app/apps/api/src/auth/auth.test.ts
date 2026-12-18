import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createFakeMailer } from "../mailer/fake.ts";
import { createAuth, reviewerEmail } from "./auth.ts";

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

  describe("Apple's reviewer", () => {
    const post = (auth: ReturnType<typeof createAuth>, path: string, body: object) =>
      auth.handler(
        new Request(`${base}/api/auth/email-otp/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify(body),
        }),
      );
    const askForCode = (auth: ReturnType<typeof createAuth>, email: string) =>
      post(auth, "send-verification-otp", { email, type: "sign-in" });
    const signIn = (auth: ReturnType<typeof createAuth>, email: string, otp: string) =>
      auth.handler(
        new Request(`${base}/api/auth/sign-in/email-otp`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify({ email, otp }),
        }),
      );

    it("sends no mail and signs in with the review code", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth({ ...options(mailer), reviewCode: "123456" });
      expect((await askForCode(auth, reviewerEmail)).status).toBe(200);
      expect(mailer.sent).toHaveLength(0);
      const res = await signIn(auth, reviewerEmail, "123456");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ user: { email: reviewerEmail } });
    });

    it("stops accepting the fixed code after too many wrong tries, until a new code is asked for", async () => {
      const auth = createAuth({ ...options(createFakeMailer()), reviewCode: "123456" });
      await askForCode(auth, reviewerEmail);
      // Better Auth allows 3 attempts by default (allowedAttempts).
      for (let i = 0; i < 4; i++) {
        expect((await signIn(auth, reviewerEmail, "654321")).status).toBeGreaterThanOrEqual(400);
      }
      expect((await signIn(auth, reviewerEmail, "123456")).status).toBeGreaterThanOrEqual(400);
      await askForCode(auth, reviewerEmail);
      expect((await signIn(auth, reviewerEmail, "123456")).status).toBe(200);
    });

    it("matches the address without regard to case", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth({ ...options(mailer), reviewCode: "123456" });
      await askForCode(auth, reviewerEmail.toUpperCase());
      expect(mailer.sent).toHaveLength(0);
      expect((await signIn(auth, reviewerEmail.toUpperCase(), "123456")).status).toBe(200);
    });

    it("refuses a wrong code", async () => {
      const auth = createAuth({ ...options(createFakeMailer()), reviewCode: "123456" });
      await askForCode(auth, reviewerEmail);
      const res = await signIn(auth, reviewerEmail, "654321");
      expect(res.status).toBeGreaterThanOrEqual(400);
    });

    it("mails the reviewer address like anyone when there is no review code", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth(options(mailer));
      await askForCode(auth, reviewerEmail);
      expect(mailer.sent).toHaveLength(1);
      expect(mailer.sent[0]?.text).toMatch(/\b\d{6}\b/);
    });

    it("ignores a review code that is not six digits", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth({ ...options(mailer), reviewCode: "12ab" });
      await askForCode(auth, reviewerEmail);
      expect(mailer.sent).toHaveLength(1);
    });

    it("does not give other addresses the review code", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth({ ...options(mailer), reviewCode: "123456" });
      await askForCode(auth, "person@example.com");
      expect(mailer.sent).toHaveLength(1);
      expect(mailer.sent[0]?.text).toMatch(/\b\d{6}\b/);
    });
  });
});
