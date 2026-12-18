// The only file that imports Better Auth. Everything else talks to this module.
import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins";
import type { Mailer } from "../mailer/mailer.ts";

// Apple's reviewer signs in with this address.
export const reviewerEmail = "app-review@example.com";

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
  const reviewCode = options.reviewCode && /^\d{6}$/.test(options.reviewCode) ? options.reviewCode : undefined;
  const isReviewer = (email: string) => reviewCode !== undefined && email.toLowerCase() === reviewerEmail;
  return betterAuth({
    database: options.database,
    secret: options.secret,
    baseURL: options.baseURL,
    // No passwords: people sign in with Apple, Google or an emailed code.
    emailAndPassword: { enabled: false },
    socialProviders: { ...(apple && { apple }), ...(google && { google }) },
    trustedOrigins: ["https://appleid.apple.com"],
    plugins: [
      emailOTP({
        otpLength: 6,
        generateOTP({ email }) {
          return reviewCode && isReviewer(email) ? reviewCode : undefined;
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
