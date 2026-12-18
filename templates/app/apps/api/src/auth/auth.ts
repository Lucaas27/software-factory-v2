// The only file that imports Better Auth. Everything else talks to this module.
import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins";
import type { Mailer } from "../mailer/mailer.ts";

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
        async sendVerificationOTP({ email, otp }) {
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
