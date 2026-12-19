// The only file that imports Better Auth. Everything else talks to this module.
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import type { Mailer } from "../mailer/mailer.ts";

// Apple's reviewer signs in with this address.
export const reviewerEmail = "app-review@example.com";

// Better Auth counts wrong tries per emailed code and starts again with each new code. The reviewer's code is the same
// every time, so the reviewer address gets one count of its own per code value, and the fixed code stops here.
export const reviewerWrongTries = 10;

// The routes that take a code for an address. A wrong code on any of them counts.
const codeRoutes = new Set([
  "/sign-in/email-otp",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/reset-password",
]);

// Rotating BETTER_AUTH_SECRET resets the tries for the current code; fine, since only the owner can rotate it.
// Keyed with the auth secret, so a reader of the database cannot reverse a 6-digit code from its key.
async function codeKeyFor(secret: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(code));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type Auth = { handler(request: Request): Promise<Response> };

type Credentials = { clientId?: string; clientSecret?: string };

export type AuthOptions = {
  enabled: boolean;
  mailer: Mailer;
  // The rest is only read when enabled, and comes from Worker bindings.
  database?: D1Database;
  secret?: string;
  baseURL?: string;
  apple?: Credentials & { appBundleIdentifier?: string };
  google?: Credentials;
  reviewCode?: string;
};

function signInIsOff(): Auth {
  return {
    async handler() {
      return Response.json({ error: "sign_in_is_off" }, { status: 404 });
    },
  };
}

function provider<T extends Credentials>(credentials: T | undefined) {
  const { clientId, clientSecret } = credentials ?? {};
  return clientId && clientSecret ? { ...credentials, clientId, clientSecret } : undefined;
}

export function createAuth(options: AuthOptions): Auth {
  if (!options.enabled) return signInIsOff();
  const apple = provider(options.apple);
  const google = provider(options.google);
  // The code exists only while a review is pending, and the account holds only
  // sample data. Anything but six digits is ignored, so a bad value cannot open it.
  // Each Worker request makes its own instance, so the flag below is never shared between requests.
  // Without the secret the code stays off: sign-in needs the secret anyway.
  const reviewCode =
    options.secret && options.reviewCode && /^\d{6}$/.test(options.reviewCode) ? options.reviewCode : undefined;
  const isReviewer = (email: string) => reviewCode !== undefined && email.toLowerCase() === reviewerEmail;
  const db = options.database;
  const codeKey = reviewCode && options.secret ? codeKeyFor(options.secret, reviewCode) : undefined;
  const wrongTries = async () => {
    if (!db || !codeKey) return 0;
    const found = await db
      .prepare('SELECT "tries" FROM "reviewer_code_tries" WHERE "codeHash" = ?')
      .bind(await codeKey)
      .first<{ tries: number }>();
    return found?.tries ?? 0;
  };
  // Set by the hook below before a code is made, because generating one cannot wait for the database.
  let fixedCodeOff = false;
  return betterAuth({
    database: options.database,
    secret: options.secret,
    baseURL: options.baseURL,
    // No passwords: people sign in with Apple, Google or an emailed code.
    emailAndPassword: { enabled: false },
    socialProviders: { ...(apple && { apple }), ...(google && { google }) },
    trustedOrigins: ["https://appleid.apple.com"],
    hooks: {
      // Once the cap is reached the fixed code neither signs in nor is handed out again.
      before: createAuthMiddleware(async (ctx) => {
        const email = (ctx.body as { email?: unknown } | undefined)?.email;
        if (typeof email !== "string" || !isReviewer(email) || !ctx.path?.includes("otp")) return;
        fixedCodeOff = (await wrongTries()) >= reviewerWrongTries;
        if (fixedCodeOff && codeRoutes.has(ctx.path)) {
          throw new APIError("TOO_MANY_REQUESTS", { message: "Too many wrong codes." });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const email = (ctx.body as { email?: unknown } | undefined)?.email;
        if (typeof email !== "string" || !isReviewer(email) || !codeRoutes.has(ctx.path ?? "")) return;
        if (!db || !codeKey || !isAPIError(ctx.context.returned)) return;
        await db
          .prepare(
            'INSERT INTO "reviewer_code_tries" ("codeHash", "tries") VALUES (?, 1) ON CONFLICT ("codeHash") DO UPDATE SET "tries" = "tries" + 1',
          )
          .bind(await codeKey)
          .run();
      }),
    },
    plugins: [
      emailOTP({
        otpLength: 6,
        generateOTP({ email }) {
          return reviewCode && isReviewer(email) && !fixedCodeOff ? reviewCode : undefined;
        },
        async sendVerificationOTP({ email, otp }) {
          if (isReviewer(email)) return;
          await options.mailer.send({
            to: email,
            subject: "Your sign-in code",
            text: `Your sign-in code is ${otp}. It expires in 5 minutes.`,
          });
        },
      }),
    ],
  });
}
