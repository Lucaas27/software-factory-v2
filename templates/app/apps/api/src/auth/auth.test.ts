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

    // Better Auth counts wrong tries per emailed code, and a new code request starts the count again. The fixed code
    // is the same every time, so the reviewer address keeps its own count per code value, in D1.
    const wrongTries = async (auth: ReturnType<typeof createAuth>, tries: number, via = "sign-in") => {
      for (let done = 0; done < tries; ) {
        await askForCode(auth, reviewerEmail);
        for (let i = 0; i < 3 && done < tries; i++, done++) {
          const res =
            via === "sign-in"
              ? await signIn(auth, reviewerEmail, "654321")
              : await post(auth, "check-verification-otp", { email: reviewerEmail, type: "sign-in", otp: "654321" });
          expect(res.status).toBeGreaterThanOrEqual(400);
        }
      }
    };

    it("stops the fixed code after 10 wrong tries in all, however often a new code is asked for", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth({ ...options(mailer), reviewCode: "246810" });
      await wrongTries(auth, 9);
      await askForCode(auth, reviewerEmail);
      expect((await signIn(auth, reviewerEmail, "246810")).status).toBe(200);
      await wrongTries(auth, 1);
      await askForCode(auth, reviewerEmail);
      expect((await signIn(auth, reviewerEmail, "246810")).status).toBeGreaterThanOrEqual(400);
      // Nothing is mailed: the random code that replaces it goes to nobody.
      expect(mailer.sent).toHaveLength(0);
    });

    it("counts wrong tries on every route that takes a code, and refuses the code on all of them once stopped", async () => {
      const auth = createAuth({ ...options(createFakeMailer()), reviewCode: "135791" });
      await wrongTries(auth, 5);
      await wrongTries(auth, 5, "check");
      const res = await post(auth, "check-verification-otp", { email: reviewerEmail, type: "sign-in", otp: "135791" });
      expect(res.status).toBeGreaterThanOrEqual(400);
      // A code that was already issued is refused too, without asking for a new one.
      expect((await signIn(auth, reviewerEmail, "135791")).status).toBeGreaterThanOrEqual(400);
    });

    it("lets a new review code sign in again, and counts nobody else's wrong tries", async () => {
      const old = createAuth({ ...options(createFakeMailer()), reviewCode: "246812" });
      await wrongTries(old, 10);
      await askForCode(old, reviewerEmail);
      expect((await signIn(old, reviewerEmail, "246812")).status).toBeGreaterThanOrEqual(400);
      const fresh = createAuth({ ...options(createFakeMailer()), reviewCode: "246813" });
      await askForCode(fresh, reviewerEmail);
      expect((await signIn(fresh, reviewerEmail, "246813")).status).toBe(200);
      const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM reviewer_code_tries").first<{ n: number }>();
      await askForCode(fresh, "person@example.com");
      for (let i = 0; i < 3; i++) await signIn(fresh, "person@example.com", "000000");
      const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM reviewer_code_tries").first<{ n: number }>();
      expect(after?.n).toBe(before?.n);
    });

    it("keys the tries on an HMAC: not the SHA-256 of the code, and different for another secret", async () => {
      const keyFor = async (secret: string, code: string) => {
        await env.DB.prepare("DELETE FROM reviewer_code_tries").run();
        const auth = createAuth({ ...options(createFakeMailer()), secret, reviewCode: code });
        await wrongTries(auth, 1);
        const row = await env.DB.prepare("SELECT codeHash FROM reviewer_code_tries").first<{ codeHash: string }>();
        return row?.codeHash;
      };
      const plain = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("246814"));
      const sha = [...new Uint8Array(plain)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const first = await keyFor("secret-one-secret-one-secret-one-0000", "246814");
      const second = await keyFor("secret-two-secret-two-secret-two-0000", "246814");
      expect(first).toBeTruthy();
      expect(first).not.toBe(sha);
      expect(first).not.toContain("246814");
      expect(second).not.toBe(first);
    });

    it("keeps the fixed code off when there is no secret", async () => {
      const mailer = createFakeMailer();
      const auth = createAuth({ ...options(mailer), secret: undefined, reviewCode: "123456" });
      await askForCode(auth, reviewerEmail);
      expect(mailer.sent).toHaveLength(1);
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
