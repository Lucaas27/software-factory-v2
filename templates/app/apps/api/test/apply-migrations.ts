import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Safe to repeat: only migrations not yet applied run.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
