import { Hono } from "hono";
import { createAuth } from "./auth/auth.ts";
import { errorsRoute } from "./features/errors/errors.route.ts";
import { healthRoute } from "./features/health/health.route.ts";
import { pagesRoute } from "./features/pages/pages.route.ts";
import type { Mailer } from "./mailer/mailer.ts";
import { createResendMailer } from "./mailer/resend.ts";

function mailerFor(env: Cloudflare.Env): Mailer {
  if (env.RESEND_API_KEY) return createResendMailer(env.RESEND_API_KEY, undefined, env.MAIL_FROM);
  return {
    async send() {
      throw new Error("mailer_not_configured");
    },
  };
}

export function createApp(env: Cloudflare.Env) {
  // Switched off unless AUTH_ENABLED is exactly "true".
  const auth = createAuth({
    enabled: env.AUTH_ENABLED === "true",
    mailer: mailerFor(env),
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    apple: {
      clientId: env.APPLE_CLIENT_ID,
      clientSecret: env.APPLE_CLIENT_SECRET,
      appBundleIdentifier: env.APPLE_APP_BUNDLE_ID,
    },
    google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
    reviewCode: env.REVIEW_SIGN_IN_CODE,
  });
  return new Hono()
    .route("/", healthRoute)
    .route("/", errorsRoute)
    .route("/", pagesRoute)
    .all("/api/auth/*", (c) => auth.handler(c.req.raw));
}

export default {
  fetch(request: Request, env: Cloudflare.Env): Response | Promise<Response> {
    return createApp(env).fetch(request, env);
  },
};
