import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// wrangler.jsonc carries a slug placeholder that Wrangler rejects as a name, so tests run
// from a copy with a plain name. One source of truth for the bindings, no drift.
function testWranglerConfig(): string {
  const text = readFileSync("wrangler.jsonc", "utf8")
    // Written in two pieces so the factory's fill does not rewrite this line.
    .replaceAll("{{" + "slug}}", "test")
    .replace('"src/index.ts"', JSON.stringify(resolve("src/index.ts")));
  mkdirSync(".wrangler", { recursive: true });
  const path = resolve(".wrangler/test-wrangler.jsonc");
  writeFileSync(path, text);
  return path;
}

export default defineConfig(async () => {
  // Tests run against the Workers pool's local D1 and R2, so no real IDs are needed.
  const migrations = await readD1Migrations("migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: testWranglerConfig() },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
