-- Wrong tries at the App Review sign-in, per reviewer code. The code itself is never stored, only its SHA-256.
-- Migrations only add: never edit this file once shipped.
CREATE TABLE "reviewer_code_tries" (
  "codeHash" TEXT NOT NULL PRIMARY KEY,
  "tries" INTEGER NOT NULL DEFAULT 0
);
