// Worker bindings and variables. Secrets arrive as bindings, never from code.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index.ts");
  }
  interface Env {
    DB: D1Database;
    FILES: R2Bucket;
    AUTH_ENABLED?: string;
    BETTER_AUTH_SECRET?: string;
    BETTER_AUTH_URL?: string;
    APPLE_CLIENT_ID?: string;
    APPLE_CLIENT_SECRET?: string;
    APPLE_APP_BUNDLE_ID?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    RESEND_API_KEY?: string;
    MAIL_FROM?: string;
    REVIEW_SIGN_IN_CODE?: string;
    SUPPORT_EMAIL?: string;
    // Test only: set by vitest.config.ts.
    TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
  }
}
